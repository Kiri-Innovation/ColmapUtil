import { useEffect, useLayoutEffect, useRef, useState } from 'react';

async function writeViewToClipboard(text) {
  if (window.isSecureContext) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // A denied write can still fall back to copying a selection.
    }
  }

  const previousFocus = document.activeElement;
  const field = document.createElement('textarea');
  field.value = text;
  field.readOnly = true;
  field.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none';
  try {
    document.body.appendChild(field);
    field.focus({ preventScroll: true });
    field.select();
    return document.execCommand('copy') === true;
  } catch {
    return false;
  } finally {
    field.remove();
    previousFocus?.focus({ preventScroll: true });
  }
}

function ManualViewCopy({ text, onClose }) {
  const dialogRef = useRef(null);
  const fieldRef = useRef(null);
  useLayoutEffect(() => {
    dialogRef.current.showModal();
    fieldRef.current.focus();
    fieldRef.current.select();
  }, []);

  return (
    <dialog ref={dialogRef} aria-label="复制视角失败" onClose={onClose}
      style={{ maxWidth: 'calc(100% - 24px)', maxHeight: 'calc(100% - 24px)', boxSizing: 'border-box' }}>
      <p>复制视角失败，请手动复制以下 JSON。</p>
      <textarea ref={fieldRef} aria-label="当前视角 JSON" readOnly value={text}
        rows={7} style={{ width: '100%', boxSizing: 'border-box' }} />
      <button type="button" onClick={() => dialogRef.current.close()}>关闭</button>
    </dialog>
  );
}

export function ViewContextMenu({ menu, onSetDefault, onResetDefault, onClose, hasDefault }) {
  const menuRef = useRef(null);
  const [feedback, setFeedback] = useState(null);
  const { x, y } = menu ?? {};

  async function copyView() {
    const text = JSON.stringify(menu.view, null, 2);
    const copied = await writeViewToClipboard(text);
    setFeedback({ copied, text });
  }

  useEffect(() => {
    if (!feedback?.copied) return;
    const timer = window.setTimeout(() => setFeedback(null), 1500);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const { width, height } = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(0, Math.min(x, document.documentElement.clientWidth - width))}px`;
    menu.style.top = `${Math.max(0, Math.min(y, document.documentElement.clientHeight - height))}px`;
  }, [x, y]);

  useEffect(() => {
    if (!menu) return;
    const handleDown = (e) => {
      if (menuRef.current && !menuRef.current.contains(e.target)) onClose();
    };
    const handleKey = (e) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('pointerdown', handleDown, true);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('pointerdown', handleDown, true);
      document.removeEventListener('keydown', handleKey);
    };
  }, [menu, onClose]);

  const item = (label, handler, disabled = false) => (
    <button
      type="button"
      className={'cu-ctx-menu-item' + (disabled ? ' cu-ctx-menu-item--disabled' : '')}
      disabled={disabled}
      onMouseDown={(e) => { e.stopPropagation(); }}
      onClick={() => { if (!disabled) { handler(); onClose(); } }}
    >
      {label}
    </button>
  );

  return (
    <>
      {menu && (
        <div ref={menuRef} className="cu-ctx-menu"
          style={{ position: 'fixed', left: x, top: y, zIndex: 2000 }}>
          {item('复制当前视角', copyView)}
          {item('设为默认视角', onSetDefault)}
          {item('重置默认视角', onResetDefault, !hasDefault)}
        </div>
      )}
      {feedback?.copied && (
        <div role="status" className="cu-ctx-menu"
          style={{ position: 'fixed', inset: 'auto auto 12px 12px', padding: '8px 12px', zIndex: 2000, pointerEvents: 'none' }}>
          视角已复制到剪贴板
        </div>
      )}
      {feedback && !feedback.copied && (
        <ManualViewCopy text={feedback.text} onClose={() => setFeedback(null)} />
      )}
    </>
  );
}
