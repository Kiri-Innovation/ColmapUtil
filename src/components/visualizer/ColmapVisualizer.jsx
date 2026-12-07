import { CanvasRenderTarget } from '@holoengineruntime';
/**
 * 3D viewer: useWebGL + HoloRP pipeline. OverlayUI for UI.
 */

import { useEffect, useRef, useCallback, useMemo, useState } from 'react';
import {
  useWebGL,
  useFpsCameraControl,
  useOrbitCameraControl,
  initAxisGridRenderer,
  getViewMatrix,
  getProjectionMatrix,
  screenToRay,
  rayPlaneIntersection,
  pointToRayDistance,
  invert4,
  HoloRP,
  Camera,
  createPointCloudObject,
  createPointCloudBuffers,
  rebaseToSecondsF32,
  createLinesObject,
  updateLinesObject,
  MaterialFactory,
} from '@holoengineruntime';
import { ColmapCanvasRenderTarget } from './colmapRenderTarget';
import { buildFrustumLinesGeometry } from '@/utils/frustumLinesGeometry';
import { buildImagePlaneMeshObjects } from '@/utils/imagePlaneMeshObjects';
import { computeTimeRange, resolveTimeWindow } from '@/utils/timeAxis';
import { OverlayUI } from './OverlayUI';
import { ViewContextMenu } from '../common/ViewContextMenu';
import { useAppContext, useSelection, useNavigation, useUI } from '@/AppContext';
import { useSetting, settings } from '../../utils/settings';
import { DEFAULT_KEYBOARD_SPEED, useViewerNavigation } from '../../HoloEngineRuntime/src/hooks/useViewerNavigation';
import { restoreViewerOrientation } from '../../viewerCameraFrame';
import { panViewerCamera, useViewerRightDrag } from '../../useViewerRightDrag';
import { ImageTextureManager } from './ImageTextureManager.js';
import { cameraWorldPositionFromPose, cameraWorldQuatFromPose } from '../../utils/colmapTransforms';
import { resolveImageFromLoaded } from '../../utils/imageFileUtils';
import { sRGBToLinear, interpolateColor } from '../../utils/colorUtils';

const FOV_MIN = 10;
const FOV_MAX = 120;
const FOV_STEP = 2;
// Bump when the cone color rule changes so an open viewer rebuilds its line buffer.
const FRUSTUM_COLOR_REV = 2;

const UNSELECTED_POINT_ALPHA = 0.1;
const UNSELECTED_POINT_COLOR_MULTIPLIER = 0.5;

const IMAGE_PLANE_ALPHA_NO_SELECTION = 0.9;
const IMAGE_PLANE_ALPHA_SELECTED = 1.0;
const IMAGE_PLANE_ALPHA_UNSELECTED = 0.3;
const IMAGE_PLANE_ALPHA_MATCHED_SELECTED = 0.7;

/** 有 Colmap 数据时：cameraSpeedMultiplier = _SPEED_MULTIPLIER * magnitudeD；无数据时用 0.5 */
const _SPEED_MULTIPLIER = 0.05;

// Factory-default orbit view applied on every mount when no localStorage override exists.
// pos=[11.87,-5.46,-2.15], orbitTarget=[5.33,-0.54,4.51].
// yaw  = atan2(-dx,-dz) = atan2(6.54,-6.66) ≈ 2.365 rad  (convention: fwdH=[-sin(y),0,-cos(y)])
// pitch = arcsin(dy/|d|) = arcsin(4.92/10.55) ≈ 0.485 rad
const FACTORY_VIEW = {
  v: 2,
  mode: 'orbit',
  pos: [11.87, -5.46, -2.15],
  yaw: 2.365,
  pitch: 0.485,
  fov: 60,
  orbitTarget: [5.33, -0.54, 4.51],
  orbitRadius: 10.55,
};

const DEFAULT_CAMERA = {
  id: 0,
  width: 1920,
  height: 1080,
  position: [10.34, -6.16, -8.86],
  rotation: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, -1],
  ],
  fx: 1000,
  fy: 1000,
  yawRad: 0,
  pitchRad: 0.42,
  forwardHorizontalRef: [0, 0, -1],
  worldUp: [0, 1, 0],
};

function useCanvasSize(canvasRef, containerRef, renderScaleRef) {
  const updateSizeRef = useRef(null);

  useEffect(() => {
    const canvas = canvasRef?.current;
    const container = containerRef?.current;
    if (!canvas || !container || !canvas.getContext) return;

    const updateSize = () => {
      if (!container || !canvas) return;
      const w = container.clientWidth;
      const h = container.clientHeight;
      if (w <= 0 || h <= 0) return;
      const scale = renderScaleRef?.current ?? 1;
      const size = CanvasRenderTarget.getRenderSize(w, h, window.devicePixelRatio || 1, scale);
      if (canvas.width !== size.width) canvas.width = size.width;
      if (canvas.height !== size.height) canvas.height = size.height;
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
    };

    updateSizeRef.current = updateSize;
    updateSize();
    const ro = new ResizeObserver(updateSize);
    ro.observe(container);
    window.addEventListener('resize', updateSize);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', updateSize);
      updateSizeRef.current = null;
    };
  }, [canvasRef, containerRef]); // renderScaleRef is a ref (stable value) — intentionally omitted

  return updateSizeRef;
}

export function ColmapVisualizer() {
  const canvasRef = useRef(null);
  const containerRef = useRef(null);
  const pipelineRef = useRef(null);
  const renderTargetRef = useRef(null);
  const pipelineCameraRef = useRef(null);
  const pointCloudObjRef = useRef(null);
  const selectedPointCloudObjRef = useRef(null);
  const frustumLinesObjRef = useRef(null);
  const matchedFrustumLinesObjRef = useRef(null);
  const matchesLinesObjRef = useRef(null);
  const imagePlaneMeshMapRef = useRef(new Map());
  const rafRef = useRef(null);
  const animationStartTimeRef = useRef(performance.now() / 1000);
  const { selectedImageId, setSelectedImageId } = useSelection();
  const { navigationHistory } = useNavigation();
  const { imageDetailId, openImageDetail, showMatchesInModal, matchedImageId, setMatchedImageId } = useUI();
  
  const { addToast } = useAppContext();
  const [ctxMenu, setCtxMenu] = useState(null); // {x, y, view}

  // Settings
  const [backgroundColor] = useSetting('ui', 'backgroundColor');
  const [axesDisplayMode] = useSetting('ui', 'axesDisplayMode');
  const [showFrustumWireframes] = useSetting('camera', 'showFrustumWireframes');
  const [showImagePlane] = useSetting('camera', 'showImagePlane');
  const [cameraScale] = useSetting('camera', 'cameraScale');
  const [frustumColorMode] = useSetting('camera', 'frustumColorMode');
  const [coneColorDividedByDataset] = useSetting('camera', 'coneColorDividedByDataset');
  const [unselectedCameraOpacity] = useSetting('camera', 'unselectedCameraOpacity');
  const [cameraProjection] = useSetting('camera', 'cameraProjection');
  const [cameraFov, setCameraFov] = useSetting('camera', 'cameraFov');
  const [cameraMode] = useSetting('camera', 'cameraMode');
  const [cameraSpeedScale] = useSetting('camera', 'cameraSpeedScale');
  const [selectionColorMode] = useSetting('camera', 'selectionColorMode');
  const [selectionColor] = useSetting('camera', 'selectionColor');
  const [selectionAnimationSpeed] = useSetting('camera', 'selectionAnimationSpeed');
  const [pointSize] = useSetting('pointCloud', 'pointSize');
  const [showPointCloud] = useSetting('pointCloud', 'showPointCloud');
  const [colorMode] = useSetting('pointCloud', 'colorMode');
  const [errorGamma] = useSetting('pointCloud', 'errorGamma');
  const [trackLengthGamma] = useSetting('pointCloud', 'trackLengthGamma');
  const [renderMode] = useSetting('pointCloud', 'renderMode'); // 'cpu' | 'gpu' (colmap4d time path)
  // colmap4d time axis (fractions of the model time range)
  const [timePosFrac] = useSetting('time', 'posFrac');
  const [timeSigmaFrac] = useSetting('time', 'sigmaFrac'); // shared window: points AND cameras
  const [timeSoftFrac] = useSetting('time', 'softFrac');   // soft-ramp band (points + cameras)

  // Colmap data (Context)
  const { colmapData, loadedFiles } = useAppContext();
  /** false = NoImage / 仅有 sparse、无栅格图：不显视锥图像平面、不解码纹理 */
  const frustumRasterOk = loadedFiles?.canResolveRasterImages !== false;

  // colmap4d time window (CPU-side): derive absolute ns from stored fractions + model range.
  const timeRange = useMemo(() => computeTimeRange(colmapData), [colmapData]);
  const { currentNs, pointSigmaNs, pointSoftNs } = useMemo(
    () =>
      resolveTimeWindow(timeRange, {
        posFrac: timePosFrac,
        sigmaFrac: timeSigmaFrac,
        softFrac: timeSoftFrac,
      }),
    [timeRange, timePosFrac, timeSigmaFrac, timeSoftFrac]
  );
  const timeActive = timeRange.hasTime;
  // Cameras share the point cloud's lifecycle: soft ramp only when points are also soft (GPU
  // point path). In CPU point mode points hard-cut, so cameras hard-cut too (camSoftNs = 0).
  const camSoftNs = renderMode === 'gpu' ? pointSoftNs : 0;

  // Temporary UI state
  const [hoveredImageId, setHoveredImageId] = useState(null);
  const [hoveredImageCardPos, setHoveredImageCardPos] = useState(null);
  const [hoveredGaussian, setHoveredGaussian] = useState(null);
  const [hoveredGaussianCardPos, setHoveredGaussianCardPos] = useState(null);
  // matchedImageIds for 3D hover (from useMemo below)
  const [matchedImageIds, setMatchedImageIds] = useState(new Set());
  const focusedImageIdRef = useRef(null);

  const defaultCamera = useMemo(() => ({ ...DEFAULT_CAMERA }), []);
  const initialViewMatrix = useMemo(() => getViewMatrix(defaultCamera), [defaultCamera]);

  const viewMatrixRef = useRef(initialViewMatrix);
  const projectionMatrixRef = useRef(null);
  const cameraRef = useRef(defaultCamera);
  const camerasRef = useRef([defaultCamera]);

  const renderScaleRef = useRef(1);
  const updateCanvasSizeRef = useCanvasSize(canvasRef, containerRef, renderScaleRef);

  // `set-render-scale` from the HoloLab parent: scale canvas DPR with xyflow zoom.
  useEffect(() => {
    const handler = (event) => {
      const d = event?.data;
      if (!d || typeof d !== 'object' || d.type !== 'set-render-scale') return;
      const raw = typeof d.scale === 'number' && Number.isFinite(d.scale) ? d.scale : 1;
      renderScaleRef.current = Math.max(0.25, raw);
      updateCanvasSizeRef.current?.();
    };
    window.addEventListener('message', handler);
    return () => window.removeEventListener('message', handler);
  }, []); // stable refs — no deps

  const {
    gl,
    meshProgram,
    meshUniforms,
    meshAttributes,
    programPointCloud,
    pointCloudUniforms,
    pointCloudAttributes,
    programLines,
    linesUniforms,
    linesAttributes,
    shaderRegistry,
  } = useWebGL(canvasRef, { antialias: false });
  
  // Unlit materials for image plane (per-state alpha)
  const unlitMaterialNoSelectionRef = useRef(null);      // no selection: alpha=0.9
  const unlitMaterialSelectedRef = useRef(null);         // selected image: alpha=1.0
  const unlitMaterialUnselectedRef = useRef(null);        // unselected: alpha=0.3
  const unlitMaterialMatchedSelectedRef = useRef(null);   // matched and selected: alpha=0.7
  useEffect(() => {
    if (shaderRegistry && !unlitMaterialNoSelectionRef.current) {
      unlitMaterialNoSelectionRef.current = MaterialFactory.createUnlit(shaderRegistry, {
        transparent: true,
        cullMode: 'none',
        alpha: IMAGE_PLANE_ALPHA_NO_SELECTION,
      });
      unlitMaterialSelectedRef.current = MaterialFactory.createUnlit(shaderRegistry, {
        transparent: false,
        cullMode: 'none',
        alpha: IMAGE_PLANE_ALPHA_SELECTED,
      });
      unlitMaterialUnselectedRef.current = MaterialFactory.createUnlit(shaderRegistry, {
        transparent: true,
        cullMode: 'none',
        alpha: IMAGE_PLANE_ALPHA_UNSELECTED,
      });
      unlitMaterialMatchedSelectedRef.current = MaterialFactory.createUnlit(shaderRegistry, {
        transparent: true,
        cullMode: 'none',
        alpha: IMAGE_PLANE_ALPHA_MATCHED_SELECTED,
      });
    }
  }, [shaderRegistry]);

  // 相机均值中心到最远相机的距离（有 Colmap 时用于缩放移动速度）
  const magnitudeD = useMemo(() => {
    try {
      if (!colmapData?.images?.size || typeof colmapData.images.values !== 'function') return 0;
      const positions = [];
      for (const image of colmapData.images.values()) {
        if (!image?.qvec || !image?.tvec) continue;
        const camera = colmapData.cameras?.get?.(image.cameraId);
        if (!camera) continue;
        const p = cameraWorldPositionFromPose(image);
        if (p && Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z)) {
          positions.push([p.x, p.y, p.z]);
        }
      }
      if (positions.length === 0) return 0;
      const n = positions.length;
      const mean = [
        positions.reduce((s, p) => s + p[0], 0) / n,
        positions.reduce((s, p) => s + p[1], 0) / n,
        positions.reduce((s, p) => s + p[2], 0) / n,
      ];
      let maxDist = 0;
      for (const p of positions) {
        const d = Math.hypot(p[0] - mean[0], p[1] - mean[1], p[2] - mean[2]);
        if (d > maxDist) maxDist = d;
      }
      return maxDist;
    } catch (_) {
      return 0;
    }
  }, [colmapData]);

  const baseSpeedMultiplier = magnitudeD > 0 ? _SPEED_MULTIPLIER * magnitudeD : 0.5;
  const getKeyboardSpeed = useCallback(() => settings.camera.get('cameraSpeedScale'), []);
  const setKeyboardSpeed = useCallback(value => settings.camera.set('cameraSpeedScale', value), []);
  const navigation = useViewerNavigation(canvasRef, { getSpeed: getKeyboardSpeed, setSpeed: setKeyboardSpeed });
  navigation.configuredSpeed = Number.isFinite(cameraSpeedScale)
    ? Math.max(0.1, Math.min(10, cameraSpeedScale))
    : DEFAULT_KEYBOARD_SPEED;

  // Camera control: orbit vs FPS hook by store
  const isOrbitMode = cameraMode === 'orbit';
  
  const fpsControls = useFpsCameraControl(
    canvasRef,
    viewMatrixRef,
    cameraRef,
    camerasRef,
    () => {}, // onViewMatrixChange
    () => {}, // onCameraChange
    0, // camerasVersion
    0, // worldUpPitchAdjust
    null, // onNotifyUserInput
    false, // disableLeftMouseButton
    baseSpeedMultiplier,
    !isOrbitMode,
    null, // onFovDelta
    navigation
  );
  
  const orbitControls = useOrbitCameraControl(
    canvasRef,
    viewMatrixRef,
    cameraRef,
    camerasRef,
    () => {}, // onViewMatrixChange
    () => {}, // onCameraChange
    0, // camerasVersion
    0, // worldUpPitchAdjust
    null, // onNotifyUserInput
    false, // disableLeftMouseButton
    baseSpeedMultiplier,
    12.69, // initialOrbitRadius — matches FACTORY_VIEW.orbitRadius
    0.6, // minOrbitRadius
    isOrbitMode,
    navigation
  );
  
  const { updateCameraFromInput: fpsUpdateCameraFromInput, focusOnTarget: fpsFocusOnTarget } = fpsControls;
  const { updateCameraFromInput: orbitUpdateCameraFromInput, focusOnTarget: orbitFocusOnTarget, orbitTargetRef, orbitDistanceRef } = orbitControls;
  
  // updateCameraFromInput by mode
  const updateCameraFromInput = isOrbitMode ? orbitUpdateCameraFromInput : fpsUpdateCameraFromInput;

  useEffect(() => {
    animationStartTimeRef.current = performance.now() / 1000;
  }, []);

  useEffect(() => {
    if (!gl || !meshProgram || !programPointCloud || !pointCloudUniforms || !pointCloudAttributes || !canvasRef.current) return;
    const extendedOptions = {
      pointCloudProgram: programPointCloud,
      pointCloudUniforms,
      pointCloudAttributes,
    };
    if (programLines && linesUniforms && linesAttributes) {
      extendedOptions.linesProgram = programLines;
      extendedOptions.linesUniforms = linesUniforms;
      extendedOptions.linesAttributes = linesAttributes;
    }
    const pipeline = new HoloRP(
      gl,
      meshProgram,
      meshProgram,
      meshProgram,
      meshUniforms,
      meshUniforms,
      meshUniforms,
      meshAttributes,
      meshAttributes,
      meshAttributes,
      extendedOptions
    );
    const initialFov = settings.camera.get('cameraFov');
    const projCam = new Camera({
      width: 1920,
      height: 1080,
      fx: 1000,
      fy: 1000,
      targetVerticalFOV: initialFov,
    });
    pipelineCameraRef.current = projCam;
    pipeline.setCamera(projCam);
    pipeline.initAxisGrid(initAxisGridRenderer);

    // Unselected point cloud (original color, alpha=UNSELECTED_POINT_ALPHA)
    const pcObj = createPointCloudObject(gl, 'colmap-points-unselected', [], []);
    const initialSize = settings.pointCloud.get('pointSize');
    pcObj.pointSize = typeof initialSize === 'number' && initialSize > 0 ? initialSize : 5;
    pcObj.alpha = UNSELECTED_POINT_ALPHA;
    pipeline.addObject(pcObj);
    pointCloudObjRef.current = pcObj;

    // Selected point cloud (original color, alpha=1.0, rendered on top)
    const selectedPcObj = createPointCloudObject(gl, 'colmap-points-selected', [], []);
    selectedPcObj.pointSize = typeof initialSize === 'number' && initialSize > 0 ? initialSize : 5;
    selectedPcObj.alpha = 1.0;
    pipeline.addObject(selectedPcObj);
    selectedPointCloudObjRef.current = selectedPcObj;

    const linesObj = createLinesObject(gl, 'frustums', [], []);
    pipeline.addObject(linesObj);
    frustumLinesObjRef.current = linesObj;

    // Matched camera frustum (white, alpha 0.5)
    const matchedFrustumLinesObj = createLinesObject(gl, 'matched-frustums', [], []);
    matchedFrustumLinesObj.alpha = 0.5;
    pipeline.addObject(matchedFrustumLinesObj);
    matchedFrustumLinesObjRef.current = matchedFrustumLinesObj;

    // Match connection lines
    const matchesLinesObj = createLinesObject(gl, 'camera-matches', [], []);
    matchesLinesObj.alpha = 0.5;
    pipeline.addObject(matchesLinesObj);
    matchesLinesObjRef.current = matchesLinesObj;

    const rt = new ColmapCanvasRenderTarget(canvasRef.current, gl);
    pipelineRef.current = pipeline;
    renderTargetRef.current = rt;

    return () => {
      const map = imagePlaneMeshMapRef.current;
      for (const [, { obj, texture }] of map) {
        pipeline.removeObject(obj.id);
        if (obj.vertexBuffer) gl.deleteBuffer(obj.vertexBuffer);
        if (obj.elementBuffer) gl.deleteBuffer(obj.elementBuffer);
        if (texture) gl.deleteTexture(texture);
      }
      map.clear();
      pipeline.removeObject('colmap-points-unselected');
      pipeline.removeObject('colmap-points-selected');
      pipeline.removeObject('frustums');
      pipeline.removeObject('matched-frustums');
      pipeline.removeObject('camera-matches');
      if (matchedFrustumLinesObjRef.current?.positionBuffer) {
        gl.deleteBuffer(matchedFrustumLinesObjRef.current.positionBuffer);
        matchedFrustumLinesObjRef.current.positionBuffer = null;
        matchedFrustumLinesObjRef.current.ready = false;
      }
      if (matchesLinesObjRef.current?.positionBuffer) {
        gl.deleteBuffer(matchesLinesObjRef.current.positionBuffer);
        matchesLinesObjRef.current.positionBuffer = null;
        matchesLinesObjRef.current.ready = false;
      }
      if (pcObj.pointPositionBuffer) gl.deleteBuffer(pcObj.pointPositionBuffer);
      if (pcObj.pointColorBuffer) gl.deleteBuffer(pcObj.pointColorBuffer);
      if (selectedPcObj.pointPositionBuffer) gl.deleteBuffer(selectedPcObj.pointPositionBuffer);
      if (selectedPcObj.pointColorBuffer) gl.deleteBuffer(selectedPcObj.pointColorBuffer);
      if (linesObj.positionBuffer) {
        gl.deleteBuffer(linesObj.positionBuffer);
        linesObj.positionBuffer = null;
        linesObj.ready = false;
      }
      pipeline.dispose();
      pipelineRef.current = null;
      renderTargetRef.current = null;
      pipelineCameraRef.current = null;
      pointCloudObjRef.current = null;
      selectedPointCloudObjRef.current = null;
      frustumLinesObjRef.current = null;
    };
  }, [gl, meshProgram, meshUniforms, meshAttributes, programPointCloud, pointCloudUniforms, pointCloudAttributes, programLines, linesUniforms, linesAttributes]);

  // Build frustum data (includes image file info)
  const frustums = useMemo(() => {
    if (!colmapData) return [];

    const result = [];

    // Image frame index map (for rig-frame color mode)
    const imageFrameIndexMap = new Map();
    const frameIndexMap = new Map();
    let frameIndex = 0;
    for (const image of colmapData.images.values()) {
      const filename = image.name.split('/').pop() || image.name;
      if (!frameIndexMap.has(filename)) {
        frameIndexMap.set(filename, frameIndex++);
      }
      imageFrameIndexMap.set(image.imageId, frameIndexMap.get(filename));
    }

    for (const image of colmapData.images.values()) {
      const camera = colmapData.cameras.get(image.cameraId);
      if (!camera) continue;

      const positionVec = cameraWorldPositionFromPose(image);
      const quaternionObj = cameraWorldQuatFromPose(image);

      // Skip invalid pose data
      if (!Number.isFinite(positionVec.x) || !Number.isFinite(positionVec.y) || !Number.isFinite(positionVec.z)) {
        continue;
      }

      result.push({
        image,
        camera,
        position: [positionVec.x, positionVec.y, positionVec.z],
        quaternion: {
          x: quaternionObj.x,
          y: quaternionObj.y,
          z: quaternionObj.z,
          w: quaternionObj.w,
        },
        datasetIndex: image.datasetIndex ?? 0,
      });
    }

    return result;
  }, [colmapData]);

  // Point IDs observed by selected camera
  const selectedImagePointIds = useMemo(() => {
    if (!colmapData || selectedImageId === null) {
      return new Set();
    }
    return colmapData.pointCloudIdsByImage.get(selectedImageId) ?? new Set();
  }, [colmapData, selectedImageId]);

  // Base point cloud: full arrays + split by selection + per-point rebased-seconds time
  // (−1 = temporally-unbounded). NO time filtering here and NO scrubber deps, so the heavy
  // buffer build does NOT re-run when the scrubber moves (that is what the GPU path needs).
  const basePointData = useMemo(() => {
    if (!colmapData) {
      return {
        unselectedPositions: null,
        unselectedColors: null,
        selectedPositions: null,
        selectedColors: null,
        point3DIds: null,
        errors: null,
        trackLengths: null,
      };
    }

    // Collect all point data
    let allPositions, allRawColors, allPoint3DIds, allErrors, allTrackLengths;
    const pointCloud = colmapData.pointCloud;
    if (!pointCloud || pointCloud.size === 0) {
      return {
        unselectedPositions: null,
        unselectedColors: null,
        selectedPositions: null,
        selectedColors: null,
        point3DIds: null,
        errors: null,
        trackLengths: null,
      };
    }
    const n = pointCloud.size;
    allPositions = new Float32Array(n * 3);
    allRawColors = new Float32Array(n * 3);
    allErrors = new Float32Array(n);
    allTrackLengths = new Uint32Array(n);
    allPoint3DIds = new Array(n);
    // Per-point time as float32 relative seconds (t − t0)/1e9; −1 = temporally-unbounded
    // (always shown). Same encoding the GPU shader expects (POINT_TIME_TIMELESS = −1).
    const t0Ns = timeRange.minNs;
    const allTimes = new Float32Array(n);
    let i = 0;
    for (const p of pointCloud.values()) {
      allPositions[i * 3] = p.xyz[0];
      allPositions[i * 3 + 1] = p.xyz[1];
      allPositions[i * 3 + 2] = p.xyz[2];
      allRawColors[i * 3] = p.rgb[0] / 255;
      allRawColors[i * 3 + 1] = p.rgb[1] / 255;
      allRawColors[i * 3 + 2] = p.rgb[2] / 255;
      allErrors[i] = p.error ?? 0;
      allTrackLengths[i] = p.track?.length ?? 0;
      allPoint3DIds[i] = p.point3DId;
      allTimes[i] = rebaseToSecondsF32(p.t, t0Ns);
      i++;
    }

    if (!allPositions || !allRawColors) {
      return {
        unselectedPositions: null,
        unselectedColors: null,
        selectedPositions: null,
        selectedColors: null,
        point3DIds: null,
        errors: null,
        trackLengths: null,
      };
    }

    const pointCount = allPositions.length / 3;
    
    // Min/max for color mapping (no filtering)
    let minError = Infinity, maxError = -Infinity;
    let minTrack = Infinity, maxTrack = -Infinity;
    
    for (let i = 0; i < pointCount; i++) {
      // Stats for color mapping
      if (colorMode === 'error' && allErrors && allErrors[i] >= 0) {
        minError = Math.min(minError, allErrors[i]);
        maxError = Math.max(maxError, allErrors[i]);
      }
      if (colorMode === 'trackLength' && allTrackLengths) {
        minTrack = Math.min(minTrack, allTrackLengths[i]);
        maxTrack = Math.max(maxTrack, allTrackLengths[i]);
      }
    }
    
    if (minError === Infinity || minError === maxError) {
      minError = 0;
      maxError = 1;
    }
    if (minTrack === Infinity || minTrack === maxTrack) {
      minTrack = 0;
      maxTrack = 1;
    }
    
    const allColors = new Float32Array(pointCount * 3);
    
    if (colorMode === 'rgb') {
      for (let i = 0; i < pointCount; i++) {
        const colorBase = i * 3;
        allColors[colorBase] = sRGBToLinear(allRawColors[colorBase]);
        allColors[colorBase + 1] = sRGBToLinear(allRawColors[colorBase + 1]);
        allColors[colorBase + 2] = sRGBToLinear(allRawColors[colorBase + 2]);
      }
    } else if (colorMode === 'error') {
      if (allErrors) {
        const startColor = [0, 1, 0];
        const endColor = [1, 0, 0];
        for (let i = 0; i < pointCount; i++) {
          const errorNorm = allErrors[i] >= 0 ? (allErrors[i] - minError) / (maxError - minError) : 0;
          const gammaCorrected = Math.pow(Math.max(0, Math.min(1, errorNorm)), errorGamma);
          const [r, g, b] = interpolateColor(startColor, endColor, gammaCorrected);
          allColors[i * 3] = r;
          allColors[i * 3 + 1] = g;
          allColors[i * 3 + 2] = b;
        }
      } else {
        allColors.fill(1);
      }
    } else if (colorMode === 'trackLength') {
      if (allTrackLengths) {
        const startColor = [0, 0, 1];
        const endColor = [1, 1, 0];
        for (let i = 0; i < pointCount; i++) {
          const trackNorm = (allTrackLengths[i] - minTrack) / (maxTrack - minTrack);
          const gammaCorrected = Math.pow(Math.max(0, Math.min(1, trackNorm)), trackLengthGamma);
          const [r, g, b] = interpolateColor(startColor, endColor, gammaCorrected);
          allColors[i * 3] = r;
          allColors[i * 3 + 1] = g;
          allColors[i * 3 + 2] = b;
        }
      } else {
        allColors.fill(1);
      }
      } else {
      for (let i = 0; i < pointCount; i++) {
        const colorBase = i * 3;
        allColors[colorBase] = sRGBToLinear(allRawColors[colorBase]);
        allColors[colorBase + 1] = sRGBToLinear(allRawColors[colorBase + 1]);
        allColors[colorBase + 2] = sRGBToLinear(allRawColors[colorBase + 2]);
      }
    }

    const unselectedPositions = [];
    const unselectedColors = [];
    const unselectedTimes = [];
    const selectedPositions = [];
    const selectedColors = [];
    const selectedTimes = [];

    const hasSelection = selectedImageId !== null && selectedImagePointIds.size > 0;

    // colmap4d: the "dim non-observed points" highlight is a covisibility feature that assumes
    // one model. Per-frame imports don't share tracks across frames, so selecting any one frame's
    // camera would dim EVERY other frame (the whole timeline goes dark). In timeActive mode, dim
    // ONLY same-frame non-observed points; other frames (and timeless points) stay full brightness.
    // (t0Ns is the rebase origin already computed above for allTimes.)
    const selectedFrameSec =
      hasSelection && timeActive
        ? rebaseToSecondsF32(colmapData.images.get(selectedImageId)?.t, t0Ns)
        : null;
    const SAME_FRAME_TOL_SEC = 1e-3; // 1e6 ns; frames are ~33 ms apart, so this cleanly isolates one

    for (let i = 0; i < pointCount; i++) {
      const point3DId = allPoint3DIds ? allPoint3DIds[i] : BigInt(i + 1);
      const isSelected = hasSelection && selectedImagePointIds.has(point3DId);

      // Decide whether this point is dimmed by the current selection.
      let dim;
      if (!hasSelection || isSelected) {
        dim = false;
      } else if (selectedFrameSec !== null) {
        // timeActive: only dim points in the selected camera's own frame (timeless t < 0 → bright)
        const t = allTimes[i];
        dim = t >= 0 && Math.abs(t - selectedFrameSec) <= SAME_FRAME_TOL_SEC;
      } else {
        dim = true; // legacy single-model behavior (no time axis): dim all non-observed points
      }

      const posBase = i * 3;
      const position = [allPositions[posBase], allPositions[posBase + 1], allPositions[posBase + 2]];
      const colorBase = i * 3;

      if (!dim) {
        selectedPositions.push(...position);
        selectedColors.push(allColors[colorBase], allColors[colorBase + 1], allColors[colorBase + 2]);
        selectedTimes.push(allTimes[i]);
      } else {
        unselectedPositions.push(...position);
        unselectedColors.push(
          allColors[colorBase] * UNSELECTED_POINT_COLOR_MULTIPLIER,      // R * multiplier
          allColors[colorBase + 1] * UNSELECTED_POINT_COLOR_MULTIPLIER,  // G * multiplier
          allColors[colorBase + 2] * UNSELECTED_POINT_COLOR_MULTIPLIER   // B * multiplier
        );
        unselectedTimes.push(allTimes[i]);
      }
    }

    return {
      // Split data for rendering (unfiltered; times in rebased seconds, −1 = timeless)
      unselectedPositions: unselectedPositions.length > 0 ? new Float32Array(unselectedPositions) : null,
      unselectedColors: unselectedColors.length > 0 ? new Float32Array(unselectedColors) : null,
      unselectedTimes: unselectedTimes.length > 0 ? new Float32Array(unselectedTimes) : null,
      selectedPositions: selectedPositions.length > 0 ? new Float32Array(selectedPositions) : null,
      selectedColors: selectedColors.length > 0 ? new Float32Array(selectedColors) : null,
      selectedTimes: selectedTimes.length > 0 ? new Float32Array(selectedTimes) : null,
      // Full data for hover (preserve indices)
      positions: allPositions,
      colors: allColors,
      point3DIds: allPoint3DIds,
      errors: allErrors,
      trackLengths: allTrackLengths,
    };
  }, [colmapData, selectedImageId, selectedImagePointIds, timeActive, colorMode, errorGamma, trackLengthGamma, timeRange.minNs]);

  // Final point data the buffers consume. GPU mode (or no time): pass base through unchanged
  // (stable reference ⇒ no re-upload while scrubbing; the shader discards out-of-window points).
  // CPU mode: rebuild the split arrays dropping out-of-window points (points with time −1 are
  // temporally-unbounded and always kept). Window is in rebased seconds to match basePointData.
  const pointCloudData = useMemo(() => {
    if (renderMode === 'gpu' || !timeActive) return basePointData;
    const curSec = (currentNs - timeRange.minNs) / 1e9;
    const sigSec = pointSigmaNs / 1e9;
    const filterSplit = (positions, colors, times) => {
      if (!positions || !times) return { positions, colors };
      const outP = [];
      const outC = [];
      for (let i = 0; i < times.length; i++) {
        const t = times[i];
        if (t >= 0 && Math.abs(t - curSec) > sigSec) continue;
        outP.push(positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]);
        outC.push(colors[i * 3], colors[i * 3 + 1], colors[i * 3 + 2]);
      }
      return {
        positions: outP.length > 0 ? new Float32Array(outP) : null,
        colors: outC.length > 0 ? new Float32Array(outC) : null,
      };
    };
    const uns = filterSplit(basePointData.unselectedPositions, basePointData.unselectedColors, basePointData.unselectedTimes);
    const sel = filterSplit(basePointData.selectedPositions, basePointData.selectedColors, basePointData.selectedTimes);
    return {
      ...basePointData,
      unselectedPositions: uns.positions,
      unselectedColors: uns.colors,
      selectedPositions: sel.positions,
      selectedColors: sel.colors,
    };
  }, [basePointData, renderMode, timeActive, currentNs, pointSigmaNs, timeRange.minNs]);

  // Update unselected point cloud
  useEffect(() => {
    const obj = pointCloudObjRef.current;
    if (!obj || !gl) return;
    const { unselectedPositions, unselectedColors, unselectedTimes } = pointCloudData;
    if (!unselectedPositions || !unselectedColors || !showPointCloud) {
      if (obj.pointPositionBuffer) { gl.deleteBuffer(obj.pointPositionBuffer); obj.pointPositionBuffer = null; }
      if (obj.pointColorBuffer) { gl.deleteBuffer(obj.pointColorBuffer); obj.pointColorBuffer = null; }
      if (obj.pointTimeBuffer) { gl.deleteBuffer(obj.pointTimeBuffer); obj.pointTimeBuffer = null; }
      obj.pointCount = 0;
      obj.ready = false;
      return;
    }
    const times = renderMode === 'gpu' ? unselectedTimes : null;
    const { pointPositionBuffer, pointColorBuffer, pointTimeBuffer, pointCount } = createPointCloudBuffers(gl, unselectedPositions, unselectedColors, times);
    if (obj.pointPositionBuffer) gl.deleteBuffer(obj.pointPositionBuffer);
    if (obj.pointColorBuffer) gl.deleteBuffer(obj.pointColorBuffer);
    if (obj.pointTimeBuffer) gl.deleteBuffer(obj.pointTimeBuffer);
    obj.pointPositionBuffer = pointPositionBuffer;
    obj.pointColorBuffer = pointColorBuffer;
    obj.pointTimeBuffer = pointTimeBuffer;
    obj.pointCount = pointCount;
    obj.ready = pointCount > 0;
  }, [gl, pointCloudData, showPointCloud, renderMode]);

  // Update selected point cloud
  useEffect(() => {
    const obj = selectedPointCloudObjRef.current;
    if (!obj || !gl) return;
    const { selectedPositions, selectedColors, selectedTimes } = pointCloudData;
    if (!selectedPositions || !selectedColors || !showPointCloud) {
      if (obj.pointPositionBuffer) { gl.deleteBuffer(obj.pointPositionBuffer); obj.pointPositionBuffer = null; }
      if (obj.pointColorBuffer) { gl.deleteBuffer(obj.pointColorBuffer); obj.pointColorBuffer = null; }
      if (obj.pointTimeBuffer) { gl.deleteBuffer(obj.pointTimeBuffer); obj.pointTimeBuffer = null; }
      obj.pointCount = 0;
      obj.ready = false;
      return;
    }
    const times = renderMode === 'gpu' ? selectedTimes : null;
    const { pointPositionBuffer, pointColorBuffer, pointTimeBuffer, pointCount } = createPointCloudBuffers(gl, selectedPositions, selectedColors, times);
    if (obj.pointPositionBuffer) gl.deleteBuffer(obj.pointPositionBuffer);
    if (obj.pointColorBuffer) gl.deleteBuffer(obj.pointColorBuffer);
    if (obj.pointTimeBuffer) gl.deleteBuffer(obj.pointTimeBuffer);
    obj.pointPositionBuffer = pointPositionBuffer;
    obj.pointColorBuffer = pointColorBuffer;
    obj.pointTimeBuffer = pointTimeBuffer;
    obj.pointCount = pointCount;
    obj.ready = pointCount > 0;
  }, [gl, pointCloudData, showPointCloud, renderMode]);

  useEffect(() => {
    const obj = pointCloudObjRef.current;
    const selectedObj = selectedPointCloudObjRef.current;
    if (!obj || !selectedObj) return;
    const size = typeof pointSize === 'number' && pointSize > 0 ? pointSize : 5;
    obj.pointSize = size;
    selectedObj.pointSize = size;
  }, [pointSize]);

  // GPU time gating uniforms (colmap4d): drive obj.timeCurrent/timeSigma each scrub tick.
  // The continuous RAF loop reads these next frame, so no per-frame JS work. In CPU mode
  // (or no time) timeEnabled=false ⇒ shader is bit-identical to the pre-4D path (zero regression).
  useEffect(() => {
    const obj = pointCloudObjRef.current;
    const selectedObj = selectedPointCloudObjRef.current;
    if (!obj || !selectedObj) return;
    const gpuTime = renderMode === 'gpu' && timeActive;
    const currentSec = (currentNs - timeRange.minNs) / 1e9;
    const sigmaSec = pointSigmaNs / 1e9;
    const span = Math.max(0, timeRange.maxNs - timeRange.minNs);
    const softSec = (timeSoftFrac * span) / 1e9;
    for (const o of [obj, selectedObj]) {
      o.timeEnabled = gpuTime;
      o.timeCurrent = currentSec;
      o.timeSigma = sigmaSec;
      o.timeSoftSigma = softSec;
    }
  }, [renderMode, timeActive, currentNs, pointSigmaNs, timeSoftFrac, timeRange.minNs, timeRange.maxNs]);

  const imageFrameIndexMap = useMemo(() => {
    const m = new Map();
    if (frustumColorMode !== 'byRigFrame' || !colmapData) return m;
    const frameIndexMap = new Map();
    let frameIndex = 0;
    for (const image of colmapData.images.values()) {
      const filename = image.name.split('/').pop() || image.name;
      if (!frameIndexMap.has(filename)) frameIndexMap.set(filename, frameIndex++);
      m.set(image.imageId, frameIndexMap.get(filename));
    }
    return m;
  }, [frustumColorMode, colmapData]);

  const frustumByImageId = useMemo(() => {
    const map = new Map();
    for (const frustum of frustums) {
      map.set(frustum.image.imageId, frustum);
    }
    return map;
  }, [frustums]);

  // Matched camera IDs (when camera selected, detail panel open, show matches on)
  const matchedCameraIds = useMemo(() => {
    if (!colmapData || selectedImageId === null || imageDetailId === null || selectedImageId !== imageDetailId || !showMatchesInModal) {
      return new Set();
    }
    const connections = colmapData.imagePairCovisibilityCount.get(selectedImageId);
    if (!connections || connections.size === 0) {
      return new Set();
    }
    
    if (matchedImageId !== null) {
      if (connections.has(matchedImageId)) {
        return new Set([matchedImageId]);
      }
      return new Set();
    }
    
    return new Set(connections.keys());
  }, [colmapData, selectedImageId, imageDetailId, showMatchesInModal, matchedImageId]);

  // Sync matchedImageIds for 3D hover highlight
  useEffect(() => {
    if (showMatchesInModal && selectedImageId !== null && imageDetailId !== null && selectedImageId === imageDetailId) {
      setMatchedImageIds(matchedCameraIds);
    } else {
      setMatchedImageIds(new Set());
    }
  }, [showMatchesInModal, selectedImageId, imageDetailId, matchedCameraIds]);

  // Update main frustum (exclude matched cameras)
  useEffect(() => {
    const linesObj = frustumLinesObjRef.current;
    if (!linesObj || !gl) return;
    const source = showFrustumWireframes && frustums.length > 0 ? frustums : [];
    const { positions, colors } = buildFrustumLinesGeometry(source, {
      cameraScale,
      selectedImageId,
      hoveredImageId,
      matchedImageIds: new Set(),
      frustumColorMode,
      imageFrameIndexMap,
      divideByDataset: coneColorDividedByDataset,
      currentTimeNs: timeActive ? currentNs : null,
      sigmaNs: timeActive ? pointSigmaNs : Infinity,
      softNs: timeActive ? camSoftNs : 0,
    });
    updateLinesObject(gl, linesObj, positions, colors);
  }, [gl, frustums, showFrustumWireframes, cameraScale, selectedImageId, hoveredImageId, matchedCameraIds, frustumColorMode, imageFrameIndexMap, coneColorDividedByDataset, timeActive, currentNs, pointSigmaNs, camSoftNs, FRUSTUM_COLOR_REV]);

  // Update matched camera frustums (white, alpha 0.5)
  useEffect(() => {
    const matchedFrustumLinesObj = matchedFrustumLinesObjRef.current;
    if (!matchedFrustumLinesObj || !gl || !colmapData) {
      if (matchedFrustumLinesObj && gl) {
        updateLinesObject(gl, matchedFrustumLinesObj, [], []);
      }
      return;
    }

    const shouldShowMatchedFrustums = selectedImageId !== null && imageDetailId !== null && selectedImageId === imageDetailId && showMatchesInModal && matchedCameraIds.size > 0;

    if (!shouldShowMatchedFrustums || !showFrustumWireframes) {
      updateLinesObject(gl, matchedFrustumLinesObj, [], []);
      return;
    }

    const matchedFrustums = frustums.filter(f => matchedCameraIds.has(f.image.imageId));
    if (matchedFrustums.length === 0) {
      updateLinesObject(gl, matchedFrustumLinesObj, [], []);
      return;
    }

    const { positions, colors } = buildFrustumLinesGeometry(matchedFrustums, {
      cameraScale,
      selectedImageId: null,
      hoveredImageId: null,
      matchedImageIds: matchedCameraIds,
      frustumColorMode,
      imageFrameIndexMap,
      divideByDataset: coneColorDividedByDataset,
    });
    updateLinesObject(gl, matchedFrustumLinesObj, positions, colors);
  }, [gl, frustums, showFrustumWireframes, cameraScale, selectedImageId, imageDetailId, showMatchesInModal, matchedCameraIds, frustumColorMode, imageFrameIndexMap, coneColorDividedByDataset, FRUSTUM_COLOR_REV]);

  // Update match connection lines (when camera selected, detail open, show matches on)
  useEffect(() => {
    const matchesLinesObj = matchesLinesObjRef.current;
    if (!matchesLinesObj || !gl || !colmapData) {
      if (matchesLinesObj && gl) {
        updateLinesObject(gl, matchesLinesObj, [], []);
      }
      return;
    }

    const shouldShowMatches = selectedImageId !== null && imageDetailId !== null && selectedImageId === imageDetailId && showMatchesInModal;

    if (!shouldShowMatches) {
      updateLinesObject(gl, matchesLinesObj, [], []);
      return;
    }

    const selectedImage = colmapData.images.get(selectedImageId);
    if (!selectedImage) {
      updateLinesObject(gl, matchesLinesObj, [], []);
      return;
    }

    const connections = colmapData.imagePairCovisibilityCount.get(selectedImageId);
    if (!connections || connections.size === 0) {
      updateLinesObject(gl, matchesLinesObj, [], []);
      return;
    }

    const selectedPos = cameraWorldPositionFromPose(selectedImage);

    const positions = [];
    const colors = [];
    const whiteColor = [1.0, 1.0, 1.0];

    if (matchedImageId !== null && connections.has(matchedImageId)) {
      const matchedImage = colmapData.images.get(matchedImageId);
      if (matchedImage) {
        const matchedPos = cameraWorldPositionFromPose(matchedImage);
        positions.push(selectedPos.x, selectedPos.y, selectedPos.z);
        colors.push(...whiteColor);
        positions.push(matchedPos.x, matchedPos.y, matchedPos.z);
        colors.push(...whiteColor);
      }
    } else {
      for (const [matchedImgId, matchCount] of connections.entries()) {
        const matchedImage = colmapData.images.get(matchedImgId);
        if (!matchedImage) continue;

        const matchedPos = cameraWorldPositionFromPose(matchedImage);

        positions.push(selectedPos.x, selectedPos.y, selectedPos.z);
        colors.push(...whiteColor);

        positions.push(matchedPos.x, matchedPos.y, matchedPos.z);
        colors.push(...whiteColor);
      }
    }
    updateLinesObject(gl, matchesLinesObj, positions, colors);
  }, [gl, colmapData, selectedImageId, imageDetailId, showMatchesInModal, matchedImageId]);

  // Texture map: imageId -> { bitmap, hasAlpha } (updated by ImageTextureManager callback)
  const textureMapRef = useRef(new Map());
  const [textureMapVersion, setTextureMapVersion] = useState(0);

  const handleTextureMapUpdate = useCallback((newTextureMap) => {
    const oldMap = textureMapRef.current;
    let hasChange = oldMap.size !== newTextureMap.size;
    if (!hasChange) {
      for (const [id, entry] of newTextureMap) {
        if (oldMap.get(id) !== entry) {
          hasChange = true;
          break;
        }
      }
    }
    if (hasChange) {
      textureMapRef.current = newTextureMap;
      setTextureMapVersion((v) => v + 1);
    }
  }, []);

  // colmap4d time gating for image planes: share the point cloud window (pointSigmaNs), so
  // planes live and die with the point cloud. Selected camera is always kept (interaction
  // floor); timeless images always shown. Planes hard-cut at the outer edge (sigma+soft) so
  // they persist through the frustum's soft fade. Sharing this filtered list with
  // ImageTextureManager ensures huge 4D sequences only decode textures in the active window.
  const planeFrustums = useMemo(() => {
    if (!frustums.length) return [];
    if (!timeActive) return frustums;
    return frustums.filter((f) => {
      if (f.image.imageId === selectedImageId) return true;
      const t = f.image.t;
      if (t === null || t === undefined) return true;
      return Math.abs(Number(t) - currentNs) <= pointSigmaNs + camSoftNs;
    });
  }, [frustums, timeActive, selectedImageId, currentNs, pointSigmaNs, camSoftNs]);

  // Notify embedded host (e.g. HoloLab Colmap4DPreview) of the active time window so it can
  // prioritize thumbnail fetches for currently visible cameras and defer out-of-window frames.
  useEffect(() => {
    if (window.parent === window || !colmapData) return;
    const timer = window.setTimeout(() => {
      try {
        window.parent.postMessage(
          {
            type: 'colmap-time-window',
            hasTime: timeActive,
            minNs: timeRange.minNs,
            maxNs: timeRange.maxNs,
            currentNs,
            sigmaNs: pointSigmaNs + camSoftNs,
            posFrac: timePosFrac,
            sigmaFrac: timeSigmaFrac,
          },
          window.location.origin
        );
      } catch { /* parent gone */ }
    }, 60);
    return () => window.clearTimeout(timer);
  }, [colmapData, timeActive, timeRange.minNs, timeRange.maxNs, currentNs, pointSigmaNs, camSoftNs, timePosFrac, timeSigmaFrac]);

  const imageTextureManagerRef = useRef(null);
  if (!imageTextureManagerRef.current) {
    imageTextureManagerRef.current = new ImageTextureManager({ onTextureMapUpdate: handleTextureMapUpdate });
  }
  useEffect(() => {
    imageTextureManagerRef.current?.update(
      planeFrustums,
      showImagePlane,
      selectedImageId,
      frustumRasterOk ? loadedFiles : null,
      frustumRasterOk
    );
  }, [planeFrustums, showImagePlane, selectedImageId, loadedFiles, frustumRasterOk]);

  // Cleanup all image plane WebGL resources on unmount or GL context change.
  useEffect(() => {
    const map = imagePlaneMeshMapRef.current;
    return () => {
      const pl = pipelineRef.current;
      for (const [, { obj, texture }] of map) {
        if (pl) pl.removeObject(obj.id);
        if (gl) {
          if (obj.vertexBuffer) gl.deleteBuffer(obj.vertexBuffer);
          if (obj.elementBuffer) gl.deleteBuffer(obj.elementBuffer);
          if (texture) gl.deleteTexture(texture);
        }
      }
      map.clear();
    };
  }, [gl]);

  // Incrementally sync image plane meshes & textures so streaming thumbnails upload each
  // WebGL texture once (O(N)) instead of tearing down and re-uploading every frustum (O(N^2)).
  useEffect(() => {
    const pipeline = pipelineRef.current;
    const map = imagePlaneMeshMapRef.current;
    if (!gl || !pipeline) return;

    const disposeEntry = (entry) => {
      pipeline.removeObject(entry.obj.id);
      if (entry.obj.vertexBuffer) gl.deleteBuffer(entry.obj.vertexBuffer);
      if (entry.obj.elementBuffer) gl.deleteBuffer(entry.obj.elementBuffer);
      if (entry.texture) gl.deleteTexture(entry.texture);
    };

    const texMap = textureMapRef.current;
    const desired = new Map();
    if (frustumRasterOk && planeFrustums.length > 0) {
      for (const f of planeFrustums) {
        const imageId = f.image.imageId;
        if ((showImagePlane || imageId === selectedImageId) && texMap?.get(imageId)?.bitmap) {
          desired.set(imageId, f);
        }
      }
    }

    for (const [imageId, entry] of map) {
      if (!desired.has(imageId)) {
        disposeEntry(entry);
        map.delete(imageId);
      }
    }

    if (desired.size === 0) return;

    const isShowingMatches = selectedImageId !== null && imageDetailId !== null && selectedImageId === imageDetailId && showMatchesInModal;
    const hasMatchedSelected = isShowingMatches && matchedImageId !== null;

    const pickMaterial = (imageId) => {
      if (selectedImageId === null) return unlitMaterialNoSelectionRef.current;
      if (hasMatchedSelected && imageId === matchedImageId) return unlitMaterialMatchedSelectedRef.current;
      if (imageId === selectedImageId) return unlitMaterialSelectedRef.current;
      return unlitMaterialUnselectedRef.current;
    };

    const toBuild = [];
    for (const [imageId, f] of desired) {
      const texEntry = texMap?.get(imageId);
      const nextBitmap = texEntry?.bitmap ?? null;
      const existing = map.get(imageId);
      const geomSame = existing
        && existing.cameraScale === cameraScale
        && existing.camera === f.camera
        && existing.posX === f.position[0]
        && existing.posY === f.position[1]
        && existing.posZ === f.position[2]
        && existing.qx === f.quaternion.x
        && existing.qy === f.quaternion.y
        && existing.qz === f.quaternion.z
        && existing.qw === f.quaternion.w;

      if (geomSame && existing.bitmap === nextBitmap) {
        const material = pickMaterial(imageId);
        if (material) existing.obj.material = material;
        continue;
      }
      if (existing) {
        disposeEntry(existing);
        map.delete(imageId);
      }
      toBuild.push(f);
    }

    if (toBuild.length > 0) {
      const list = buildImagePlaneMeshObjects(gl, toBuild, texMap, {
        cameraScale,
        selectedImageId,
        showImagePlane,
        allowRasterTextures: frustumRasterOk,
      });
      for (const { imageId, obj, texture } of list) {
        const f = desired.get(imageId);
        const texEntry = texMap?.get(imageId);
        const material = pickMaterial(imageId);
        if (material) obj.material = material;
        pipeline.addObject(obj);
        map.set(imageId, {
          obj,
          texture,
          bitmap: texEntry?.bitmap ?? null,
          cameraScale,
          camera: f.camera,
          posX: f.position[0],
          posY: f.position[1],
          posZ: f.position[2],
          qx: f.quaternion.x,
          qy: f.quaternion.y,
          qz: f.quaternion.z,
          qw: f.quaternion.w,
        });
      }
    }
  }, [gl, planeFrustums, cameraScale, selectedImageId, showImagePlane, textureMapVersion, imageDetailId, showMatchesInModal, matchedImageId, frustumRasterOk]);

  // Hex color to RGB (0-1)
  const backgroundColorRgb = useMemo(() => {
    try {
      const hex = backgroundColor.trim().replace('#', '');
      if (hex.length !== 6) {
        return [0.176, 0.176, 0.188]; // #2d2d30 fallback
      }
      const r = parseInt(hex.substring(0, 2), 16) / 255;
      const g = parseInt(hex.substring(2, 4), 16) / 255;
      const b = parseInt(hex.substring(4, 6), 16) / 255;
      if (isNaN(r) || isNaN(g) || isNaN(b)) {
        return [0.176, 0.176, 0.188];
      }
      return [r, g, b];
    } catch (e) {
      return [0.176, 0.176, 0.188];
    }
  }, [backgroundColor]);

  const showGrid = useMemo(() => {
    return axesDisplayMode === 'grid' || axesDisplayMode === 'both';
  }, [axesDisplayMode]);

  const showAxes = useMemo(() => {
    return axesDisplayMode === 'axes' || axesDisplayMode === 'both';
  }, [axesDisplayMode]);

  const render = useCallback(() => {
    const canvas = canvasRef.current;
    const pipeline = pipelineRef.current;
    const renderTarget = renderTargetRef.current;
    if (!gl || !canvas || !pipeline || !renderTarget) return;

    const view = viewMatrixRef.current;
    if (!view || view.length !== 16) return;

    const w = canvas.width;
    const h = canvas.height;
    if (w <= 0 || h <= 0) return;

    const projCam = pipelineCameraRef.current;
    if (projCam) {
      projCam.targetVerticalFOV = cameraProjection === 'perspective' ? cameraFov : null;
      projCam.width = w;
      projCam.height = h;
      projectionMatrixRef.current = projCam.projectionMatrix;
    }

    const onBeforeRender = () => {
      gl.clearColor(backgroundColorRgb[0], backgroundColorRgb[1], backgroundColorRgb[2], 1);
      pipeline.setViewMatrix(view);
      pipeline.setCamera(projCam);
      pipeline.enableAxisGrid = showGrid || showAxes;
      pipeline.showGrid = showGrid;
      pipeline.showAxes = showAxes;
    };
    pipeline.render(renderTarget, onBeforeRender);
  }, [gl, backgroundColorRgb, showGrid, showAxes, cameraProjection, cameraFov]);

  useEffect(() => {
    let running = true;
    let lastFrameTime = performance.now();
    const loop = () => {
      if (!running) return;
      const now = performance.now();
      const deltaTime = (now - lastFrameTime) / 1000;
      lastFrameTime = now;
      updateCameraFromInput(deltaTime);
      render();
      rafRef.current = requestAnimationFrame(loop);
    };
    rafRef.current = requestAnimationFrame(loop);
    return () => {
      running = false;
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    };
  }, [updateCameraFromInput, render]);


  const captureView = useCallback(() => {
    const cam = cameraRef.current;
    if (!cam) return null;
    const fov = cameraFov;

    if (isOrbitMode && orbitTargetRef?.current) {
      const pos = cam._position ?? cam.position;
      const target = orbitTargetRef.current;
      const radius = orbitDistanceRef?.current ?? null;
      // Derive yaw/pitch from the actual pos→target direction.
      // In orbit mode cam._yawRad is always 0 (reset by applyOrbitRotation),
      // so using it would serialise a stale FPS residue instead of the real azimuth.
      const dx = target[0] - pos[0];
      const dy = target[1] - pos[1];
      const dz = target[2] - pos[2];
      const mag = Math.hypot(dx, dy, dz);
      const pitch = mag > 1e-6 ? Math.asin(Math.max(-1, Math.min(1, dy / mag))) : 0;
      // Convention: forwardHorizontalRef = [-sin(yaw), 0, -cos(yaw)]
      // → yaw = atan2(-fwd.x, -fwd.z)
      const yaw = mag > 1e-6 ? Math.atan2(-dx, -dz) : 0;
      return {
        v: 2,
        mode: 'orbit',
        pos: [...pos],
        up: cam.worldUp,
        cameraFrame: cam.navigationFrame,
        yaw,
        pitch,
        fov,
        orbitTarget: [...target],
        orbitRadius: radius,
      };
    }

    // FPS mode
    const pos = cam._position ?? cam.position;
    return {
      v: 2,
      mode: 'fps',
      pos: [...pos],
      cameraFrame: cam.navigationFrame,
      yaw: cam._yawRad ?? cam.yawRad ?? 0,
      pitch: cam._pitchRad ?? cam.pitchRad ?? 0,
      fov,
    };
  }, [cameraFov, isOrbitMode, orbitTargetRef, orbitDistanceRef]);

  const applyView = useCallback((view) => {
    try {
      const cam = cameraRef.current;
      if (!cam) return;

      // Determine mode: v2 explicit; v1 heuristic (orbitTarget present → orbit).
      const mode = view.mode ?? (view.orbitTarget ? 'orbit' : 'fps');

      if (mode === 'orbit' && view.orbitTarget && view.orbitRadius != null) {
        const target = view.orbitTarget;
        const radius = view.orbitRadius;

        // Resolve yaw/pitch.
        // v2 (mode field present): angles are already derived from pos→target geometry.
        // v1 compat (no mode field): stored yaw may be a stale FPS residue — re-derive
        //   from the stored pos→target vector if pos is available.
        let yaw, pitch;
        if (view.mode === 'orbit' && view.yaw !== undefined && view.pitch !== undefined) {
          yaw = view.yaw;
          pitch = view.pitch;
        } else if (view.pos) {
          const dx = target[0] - view.pos[0];
          const dy = target[1] - view.pos[1];
          const dz = target[2] - view.pos[2];
          const mag = Math.hypot(dx, dy, dz);
          pitch = mag > 1e-6 ? Math.asin(Math.max(-1, Math.min(1, dy / mag))) : 0;
          yaw = mag > 1e-6 ? Math.atan2(-dx, -dz) : 0;
        } else {
          yaw = view.yaw ?? 0;
          pitch = view.pitch ?? 0;
        }

        // Reconstruct camera position and orientation from orbit geometry.
        // forwardHorizontalRef = [-sin(yaw), 0, -cos(yaw)]  (yaw=0 → looking in -Z)
        const fwdH = [-Math.sin(yaw), 0, -Math.cos(yaw)];
        restoreViewerOrientation(cam, view, fwdH, 0, pitch);
        const forward = cam.rotation.map(row => row[2]);
        cam.position = target.map((value, i) => value - forward[i] * radius);
        viewMatrixRef.current = cam.viewMatrix;
        if (view.fov !== undefined && view.fov !== cameraFov) setCameraFov(view.fov);
        if (orbitTargetRef) orbitTargetRef.current = [...target];
        if (orbitDistanceRef) orbitDistanceRef.current = radius;
        orbitControls.orbitTargetDistanceRef.current = radius;
      } else {
        // FPS mode
        if (view.pos) cam.position = view.pos;
        restoreViewerOrientation(cam, view, [0, 0, -1], view.yaw ?? 0, view.pitch ?? 0);
        // A saved Fly view can be restored while the viewer is in Orbit.
        // Align its latent pivot before the first zoom or rotation.
        const radius = orbitDistanceRef.current;
        const forward = cam.rotation.map(row => row[2]);
        orbitTargetRef.current = cam.position.map((value, i) => value + forward[i] * radius);
        orbitControls.orbitTargetDistanceRef.current = radius;
        viewMatrixRef.current = cam.viewMatrix;
        if (view.fov !== undefined && view.fov !== cameraFov) setCameraFov(view.fov);
      }
    } catch (err) {
      console.warn('[ColmapVisualizer] applyView failed', err);
    }
  }, [cameraFov, setCameraFov, orbitTargetRef, orbitDistanceRef]);

  // Embedded HoloLab cards own one workflow-wide view.  A standalone
  // ColmapUtil page never receives this message and retains its localStorage
  // fallback below.
  const [workflowViewManaged, setWorkflowViewManaged] = useState(false);
  const [workflowView, setWorkflowView] = useState(null);
  const workflowFactoryRef = useRef(null);
  const announcedReadyRef = useRef(false);
  useEffect(() => {
    const handler = (event) => {
      if (event.origin !== window.location.origin || event.data?.type !== 'hololab-viewer-camera') return;
      const managed = event.data.managed === true;
      setWorkflowViewManaged(managed);
      setWorkflowView(event.data.has_default === false ? null : event.data.view ?? null);
      if (event.data.factory_view) workflowFactoryRef.current = event.data.factory_view;
      // A missing/unavailable workflow service deliberately falls back to
      // this viewer's localStorage default; do not overwrite it with null.
      if (managed) applyView(event.data.view ?? workflowFactoryRef.current);
    };
    window.addEventListener('message', handler);
    if (!announcedReadyRef.current) {
      announcedReadyRef.current = true;
      window.parent.postMessage({ type: 'hololab-viewer-ready', viewer_id: 'colmap' }, window.location.origin);
    }
    return () => window.removeEventListener('message', handler);
  }, [applyView]);

  const publishWorkflowView = useCallback((view) => {
    if (!workflowViewManaged || window.parent === window) return;
    window.parent.postMessage({ type: 'hololab-viewer-camera-default', view }, window.location.origin);
  }, [workflowViewManaged]);

  // Apply saved view or factory default on every mount.
  useEffect(() => {
    try {
      const raw = localStorage.getItem('colmaputil.default_view');
      const saved = raw ? JSON.parse(raw) : null;
      applyView(saved?.v >= 1 ? saved : FACTORY_VIEW);
    } catch (err) {
      console.warn('[ColmapVisualizer] could not restore default view', err);
      applyView(FACTORY_VIEW);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []); // mount only

  useViewerRightDrag(canvasRef, {
    navigation,
    pan(dx, dy, canvas) {
      const camera = cameraRef.current;
      if (!panViewerCamera(camera, orbitTargetRef, viewMatrixRef.current,
        projectionMatrixRef.current, canvas, dx, dy, orbitDistanceRef.current)) return false;
      viewMatrixRef.current = camera.viewMatrix;
      return true;
    },
    openMenu(event) {
      const view = captureView();
      if (view) setCtxMenu({ x: event.clientX, y: event.clientY, view });
    },
  });

  // Detect hovered frustum
  const detectHoveredFrustum = useCallback((mouseX, mouseY) => {
    if (!canvasRef.current || !frustums.length || !showFrustumWireframes) {
      return null;
    }

    const canvas = canvasRef.current;
    const rect = canvas.getBoundingClientRect();
    const x = mouseX - rect.left;
    const y = mouseY - rect.top;

    // Device pixel ratio
    const dpr = Math.min(window.devicePixelRatio ?? 1, 2);
    const canvasX = x * dpr;
    const canvasY = y * dpr;

    const view = viewMatrixRef.current;
    if (!view || view.length !== 16) return null;

    const w = canvas.width;
    const h = canvas.height;
    if (w <= 0 || h <= 0) return null;

    const proj = projectionMatrixRef.current || (() => {
      const fovRad = (cameraFov * Math.PI) / 180;
      const fy = (h / 2) / Math.tan(fovRad / 2);
      const fx = (w / 2) / Math.tan(fovRad / 2);
      return getProjectionMatrix(fx, fy, w, h);
    })();

    // Ray from screen
    const ray = screenToRay(canvasX, canvasY, view, proj, w, h);
    if (!ray) return null;

    // Intersect each frustum plane
    let closestHit = null;
    let closestDistance = Infinity;

    frustums.forEach((f) => {
      const camera = f.camera;
      const position = f.position;
      const quaternion = f.quaternion;

      // Frustum far plane (image plane)
      const focalLength = camera.params[0] || 1;
      const aspectRatio = camera.width / camera.height;
      const far = cameraScale * 1.0;
      const fov = 2 * Math.atan(camera.height / (2 * focalLength));
      const tanHalfFov = Math.tan(fov / 2);
      const farHeight = far * tanHalfFov;
      const farWidth = farHeight * aspectRatio;

      // Far plane center (camera local space)
      const localCenter = [0, 0, far];

      // Transform to world space
      const transformPoint = (localPoint) => {
        const [x, y, z] = localPoint;
        const qx = quaternion.x;
        const qy = quaternion.y;
        const qz = quaternion.z;
        const qw = quaternion.w;

        const qvx = qw * x + qy * z - qz * y;
        const qvy = qw * y + qz * x - qx * z;
        const qvz = qw * z + qx * y - qy * x;
        const qvw = -qx * x - qy * y - qz * z;

        const worldX = qvx * qw + qvw * -qx + qvy * -qz - qvz * -qy;
        const worldY = qvy * qw + qvw * -qy + qvz * -qx - qvx * -qz;
        const worldZ = qvz * qw + qvw * -qz + qvx * -qy - qvy * -qx;

        return [
          worldX + position[0],
          worldY + position[1],
          worldZ + position[2],
        ];
      };

      const worldCenter = transformPoint(localCenter);

      // Plane normal (camera forward, +Z in camera space)
      const forward = transformPoint([0, 0, 1]);
      const normal = [
        forward[0] - position[0],
        forward[1] - position[1],
        forward[2] - position[2],
      ];
      const normalLen = Math.hypot(normal[0], normal[1], normal[2]);
      if (normalLen < 1e-6) return;
      const normalNorm = [normal[0] / normalLen, normal[1] / normalLen, normal[2] / normalLen];

      // Ray-plane intersection
      const t = rayPlaneIntersection(ray, {
        point: worldCenter,
        normal: normalNorm,
        size: [farWidth * 2, farHeight * 2],
      });

      if (t !== null && t < closestDistance) {
        closestDistance = t;
        closestHit = f.image.imageId;
      }
    });

    return closestHit;
  }, [frustums, showFrustumWireframes, cameraScale, cameraFov]);

  const lastMousePosRef = useRef(null);
  const lastPointHoverTimeRef = useRef(0);

  const getPointInfoByIndex = useCallback((index) => {
    const { positions, colors, point3DIds, errors, trackLengths } = pointCloudData;
    if (!positions) return null;
    const base = index * 3;
    const position = [positions[base], positions[base + 1], positions[base + 2]];
    const color = colors ? [
      Math.round((colors[base] ?? 0) * 255),
      Math.round((colors[base + 1] ?? 0) * 255),
      Math.round((colors[base + 2] ?? 0) * 255),
    ] : null;
    const point3DId = point3DIds ? point3DIds[index] : BigInt(index + 1);
    const error = errors ? errors[index] : null;
    const trackLength = trackLengths ? trackLengths[index] : null;
    return { index, position, color, point3DId, error, trackLength };
  }, [pointCloudData]);

  const detectHoveredPoint = useCallback((mouseX, mouseY) => {
    if (!canvasRef.current || !pointCloudData.positions) return null;

    const canvas = canvasRef.current;
    const rect = canvas.getBoundingClientRect();
    const x = mouseX - rect.left;
    const y = mouseY - rect.top;

    const dpr = Math.min(window.devicePixelRatio ?? 1, 2);
    const canvasX = x * dpr;
    const canvasY = y * dpr;

    const view = viewMatrixRef.current;
    if (!view || view.length !== 16) return null;

    const w = canvas.width;
    const h = canvas.height;
    if (w <= 0 || h <= 0) return null;

    const proj = projectionMatrixRef.current || (() => {
      const fovRad = (cameraFov * Math.PI) / 180;
      const fy = (h / 2) / Math.tan(fovRad / 2);
      const fx = (w / 2) / Math.tan(fovRad / 2);
      return getProjectionMatrix(fx, fy, w, h);
    })();

    const ray = screenToRay(canvasX, canvasY, view, proj, w, h);
    if (!ray) return null;

    const projFx = Math.abs((proj?.[0] ?? 0) * w * 0.5);
    const fx = projFx > 0 ? projFx : (w / 2);
    const sizePx = Math.max(1, pointSize * dpr);

    const positions = pointCloudData.positions;
    let closestIndex = -1;
    let closestT = Infinity;

    for (let i = 0; i < positions.length; i += 3) {
      const px = positions[i];
      const py = positions[i + 1];
      const pz = positions[i + 2];

      const toPoint = [px - ray.origin[0], py - ray.origin[1], pz - ray.origin[2]];
      const t = toPoint[0] * ray.direction[0] + toPoint[1] * ray.direction[1] + toPoint[2] * ray.direction[2];
      if (t <= 0 || t >= closestT) continue;

      const dist = pointToRayDistance([px, py, pz], ray);
      const depth = t;
      const halfSizeWorld = (sizePx * 0.5) * (depth / fx);
      const threshold = Math.max(halfSizeWorld * 1.1, 0.0001);

      if (dist <= threshold) {
        closestIndex = i / 3;
        closestT = t;
      }
    }

    if (closestIndex < 0) return null;
    return getPointInfoByIndex(closestIndex);
  }, [pointCloudData, pointSize, cameraFov, getPointInfoByIndex]);

  const handleMouseMove = useCallback((e) => {
    // Camera and point cloud hover

    if (e.buttons & 2) {
      if (hoveredImageId !== null) {
        setHoveredImageId(null);
        setHoveredImageCardPos(null);
      }
      if (hoveredGaussian !== null) setHoveredGaussian(null);
      document.body.style.cursor = '';
      return;
    }

    lastMousePosRef.current = { x: e.clientX, y: e.clientY };

    // Prefer camera hover (skip point if camera hovered)
    const hoveredId = detectHoveredFrustum(e.clientX, e.clientY);
    
    // Update camera hover
    if (hoveredId !== hoveredImageId) {
      setHoveredImageId(hoveredId);
      // Update card position only when hovered camera changes
      if (hoveredId !== null) {
        setHoveredImageCardPos({ x: e.clientX, y: e.clientY });
      } else {
        setHoveredImageCardPos(null);
      }
    }
    
    if (hoveredId !== null) {
      document.body.style.cursor = 'pointer';
      if (hoveredGaussian !== null) {
        setHoveredGaussian(null);
      }
    } else {
      document.body.style.cursor = '';
      const now = performance.now();
      if (now - lastPointHoverTimeRef.current >= 80) {
        lastPointHoverTimeRef.current = now;
        const pointHit = detectHoveredPoint(e.clientX, e.clientY);
        if (pointHit) {
          // New point hover (by point3DId)
          const isNewPoint = !hoveredGaussian || 
            (hoveredGaussian.point3DId !== pointHit.point3DId);
          
          setHoveredGaussian(pointHit);
          
          // Update card position only when hovered point changes
          if (isNewPoint) {
            setHoveredGaussianCardPos({ x: e.clientX, y: e.clientY });
          }
        } else if (hoveredGaussian !== null) {
          setHoveredGaussian(null);
          setHoveredGaussianCardPos(null);
        }
      }
    }
  }, [detectHoveredFrustum, hoveredImageId, detectHoveredPoint, hoveredGaussian]);

  // Mouse leave handler
  const handleMouseLeave = useCallback(() => {
    if (hoveredImageId !== null) {
      setHoveredImageId(null);
      setHoveredImageCardPos(null);
    }
    document.body.style.cursor = '';
    if (hoveredGaussian !== null) {
      setHoveredGaussian(null);
      setHoveredGaussianCardPos(null);
    }
  }, [hoveredImageId, hoveredGaussian]);

  // Clear focus when selected camera changes (cleared on click-unselect only)
  useEffect(() => {
    if (selectedImageId === null) {
      focusedImageIdRef.current = null;
    } else if (selectedImageId !== focusedImageIdRef.current) {
      // Do not clear focus here (may be selected from gallery etc.)
    }
  }, [selectedImageId]);

  const handleClick = useCallback((e) => {
    const cameraControls = !isOrbitMode ? fpsControls : orbitControls;
    if (cameraControls?.hasDragged?.current) {
      return;
    }
    
    // Fallback: compare mouse down vs up position
    const mouseDownPos = cameraControls?.getMouseDownPos?.();
    if (mouseDownPos) {
      const dx = Math.abs(e.clientX - mouseDownPos.x);
      const dy = Math.abs(e.clientY - mouseDownPos.y);
      const DRAG_THRESHOLD = 5;
      if (dx > DRAG_THRESHOLD || dy > DRAG_THRESHOLD) {
        return;
      }
    }

    const hoveredId = detectHoveredFrustum(e.clientX, e.clientY);
    if (hoveredId !== null) {
      if (hoveredId === selectedImageId) {
        if (hoveredId === focusedImageIdRef.current) {
          openImageDetail(hoveredId);
        } else {
          const frustum = frustumByImageId.get(hoveredId);
          if (frustum?.position) {
            if (isOrbitMode) {
              orbitFocusOnTarget(frustum.position);
            } else {
              fpsFocusOnTarget(frustum.position);
            }
            focusedImageIdRef.current = hoveredId;
          }
        }
      } else {
        setSelectedImageId(hoveredId);
        focusedImageIdRef.current = null;
        
        if (imageDetailId !== null) {
          openImageDetail(hoveredId);
        }
      }
    } else {
      if (selectedImageId !== null) {
        setSelectedImageId(null);
        focusedImageIdRef.current = null;
      }
    }
  }, [detectHoveredFrustum, selectedImageId, setSelectedImageId, isOrbitMode, frustumByImageId, orbitFocusOnTarget, fpsFocusOnTarget]);

  const handleDoubleClick = useCallback((e) => {
    const hoveredId = detectHoveredFrustum(e.clientX, e.clientY);
    if (hoveredId !== null) {
      setSelectedImageId(hoveredId);
      if (isOrbitMode) {
        const frustum = frustumByImageId.get(hoveredId);
        if (frustum?.position) {
          orbitControls.focusOnTarget(frustum.position);
          focusedImageIdRef.current = hoveredId;
        }
      }
    }
  }, [detectHoveredFrustum, setSelectedImageId, isOrbitMode, frustumByImageId, orbitControls]);

  // Wheel adjusts FOV when perspective + hovering selected image (same as View menu slider)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const handleWheel = (e) => {
      if (
        cameraProjection !== 'perspective' ||
        hoveredImageId !== selectedImageId ||
        selectedImageId == null
      ) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      const delta = e.deltaY > 0 ? FOV_STEP : -FOV_STEP;
      const newFov = Math.max(FOV_MIN, Math.min(FOV_MAX, cameraFov + delta));
      setCameraFov(newFov);
    };
    canvas.addEventListener('wheel', handleWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', handleWheel);
  }, [cameraProjection, hoveredImageId, selectedImageId, cameraFov, setCameraFov]);

  const hoveredImageInfo = useMemo(() => {
    if (!hoveredImageId || !colmapData) return null;

    const image = colmapData.images.get(hoveredImageId);
    if (!image) return null;

    const stats = hoveredImageId != null && colmapData
      ? {
          numPoints3D: colmapData.imageNumPoints3D.get(hoveredImageId) ?? 0,
          avgError: colmapData.imageAvgError.get(hoveredImageId) ?? 0,
          covisibleCount: colmapData.imageCovisibleCount.get(hoveredImageId) ?? 0,
        }
      : null;
    const numPoints3D = stats?.numPoints3D ?? 0;
    const isSelected = hoveredImageId === selectedImageId;
    const isMatched = matchedImageIds.has ? matchedImageIds.has(hoveredImageId) : false;
    const lastNavigationToImageId = navigationHistory && navigationHistory.length > 0 
      ? navigationHistory[navigationHistory.length - 1].toImageId 
      : null;
    const wouldGoBack = hoveredImageId === lastNavigationToImageId;

    return {
      image,
      numPoints3D,
      isSelected,
      isMatched,
      wouldGoBack,
    };
  }, [hoveredImageId, colmapData, selectedImageId, matchedImageIds, navigationHistory]);

  return (
    <div
      ref={containerRef}
      className="w-full h-full relative isolate"
      style={{ backgroundColor }}
    >
      <canvas
        ref={canvasRef}
        style={{
          display: 'block',
          width: '100%',
          height: '100%',
          outline: 'none',
        }}
        tabIndex={0}
        onMouseMove={handleMouseMove}
        onMouseLeave={handleMouseLeave}
        onClick={handleClick}
        onDoubleClick={handleDoubleClick}
      />
      <OverlayUI />
      <ViewContextMenu
        menu={ctxMenu}
        onClose={() => setCtxMenu(null)}
        onSetDefault={() => {
          if (workflowViewManaged) {
            setWorkflowView(ctxMenu.view);
            publishWorkflowView(ctxMenu.view);
          } else {
            localStorage.setItem('colmaputil.default_view', JSON.stringify(ctxMenu.view));
          }
          addToast({ message: '已设为默认视角', type: 'success', duration: 1500 });
        }}
        onResetDefault={() => {
          if (workflowViewManaged) {
            setWorkflowView(null);
            applyView(workflowFactoryRef.current);
            publishWorkflowView(null);
          } else {
            localStorage.removeItem('colmaputil.default_view');
            applyView(FACTORY_VIEW);
          }
          addToast({ message: '已重置默认视角', type: 'info', duration: 1500 });
        }}
        hasDefault={!!ctxMenu && (workflowViewManaged ? !!workflowView : !!localStorage.getItem('colmaputil.default_view'))}
      />
      {/* Image plane textures driven by ImageTextureManager in useEffect */}
      {/* Hover card: camera info */}
      {hoveredImageInfo && hoveredImageCardPos && (
        <div
          style={{
            position: 'fixed',
            left: hoveredImageCardPos.x + 12,
            top: hoveredImageCardPos.y + 12,
            pointerEvents: 'none',
            zIndex: 1000,
          }}
        >
          <div className="cu-hover-card">
            <div className="cu-hover-card-title">{hoveredImageInfo.image.name}</div>
            <div className="cu-hover-card-subtitle">#{hoveredImageInfo.image.imageId}</div>
            <div className="cu-hover-card-subtitle">{hoveredImageInfo.numPoints3D} points</div>
            <div className="cu-hover-card-hint">
              <div className="cu-hover-card-hint-row">
                <svg className="cu-hover-card-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <rect x="6" y="2" width="12" height="20" rx="6"/>
                  <path d="M12 2v8"/>
                  <rect x="6" y="2" width="6" height="8" rx="3" fill="currentColor" opacity="0.5"/>
                </svg>
                Left: select
              </div>
              <div className="cu-hover-card-hint-row">
                <div style={{ position: 'relative', display: 'inline-flex', alignItems: 'center' }}>
                  <svg className="cu-hover-card-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <rect x="6" y="2" width="12" height="20" rx="6"/>
                    <path d="M12 2v8"/>
                    <rect x="6" y="2" width="6" height="8" rx="3" fill="currentColor" opacity="0.5"/>
                  </svg>
                  <span style={{ 
                    position: 'absolute', 
                    right: '-8px', 
                    top: '-4px', 
                    fontSize: '8px', 
                    fontWeight: 'bold',
                    color: 'currentColor',
                    lineHeight: 1
                  }}>×2</span>
                </div>
                Double: fly to
              </div>
            </div>
          </div>
        </div>
      )}
      {/* Hover card: point info */}
      {hoveredGaussian && hoveredGaussianCardPos && !hoveredImageInfo && (
        <div
          style={{
            position: 'fixed',
            left: hoveredGaussianCardPos.x + 12,
            top: hoveredGaussianCardPos.y + 12,
            pointerEvents: 'none',
            zIndex: 1000,
          }}
        >
          <div className="cu-hover-card">
            <div className="cu-hover-card-title">Point #{String(hoveredGaussian.point3DId ?? hoveredGaussian.index)}</div>
            <div className="cu-hover-card-subtitle">
              XYZ: {hoveredGaussian.position[0].toFixed(4)}, {hoveredGaussian.position[1].toFixed(4)}, {hoveredGaussian.position[2].toFixed(4)}
            </div>
            {hoveredGaussian.color && (
              <div className="cu-hover-card-subtitle">
                RGB: {hoveredGaussian.color[0]}, {hoveredGaussian.color[1]}, {hoveredGaussian.color[2]}
              </div>
            )}
            {hoveredGaussian.trackLength !== null && (
              <div className="cu-hover-card-subtitle">Track: {hoveredGaussian.trackLength}</div>
            )}
            {hoveredGaussian.error !== null && (
              <div className="cu-hover-card-subtitle">Error: {hoveredGaussian.error.toFixed(4)}</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
