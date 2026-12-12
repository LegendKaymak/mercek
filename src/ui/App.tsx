// Layout and keyboard shortcuts.
import { useEffect, useState } from 'preact/hooks';
import { invert } from '../img/mask';
import { addReference, copyImage, deleteLayers, duplicateLayer, incomingImage, mergeDown, openFile, openUrl, reorderLayer } from '../app/media';
import { refreshBalance } from '../app/ops';
import { init as initPersist, listProjects, type ProjectSummary } from '../app/persist';
import {
  activeLayer, activeLayerObj, actualSize, brushSize, commitSoon, compare, dialog, doc, editingText, fitView, initTheme, locked, openProject, patchLayer, project,
  panelOpen, pickedLayers, redo, runTask, safely, selectAll, selection, stripOpen, toast, tool, undo, viewport, zoomAt,
} from '../app/store';
import { frozen, History, Layers, Status, StorageNote, Toolbar, TOOL_KEYS, TopBar } from './Chrome';
import { Btn, Icon, pickFiles, Tooltips } from './common';
import { Dialogs } from './Dialogs';
import { Properties } from './Panels';
import { Workspace } from './Workspace';

/** True when the key belongs to the control that has focus, so the app's shortcuts stay out of its way. */
function typing(e: Event): boolean {
  const el = e.target as HTMLElement | null;
  if (!el) return false;
  if (el.tagName === 'TEXTAREA' || el.isContentEditable) return true;
  if (el.tagName !== 'INPUT' && el.tagName !== 'SELECT') return false;
  if (el.tagName === 'INPUT' && !['range', 'checkbox', 'radio', 'color', 'button', 'file'].includes((el as HTMLInputElement).type)) return true;
  // A slider, checkbox or list keeps focus after it is used. It needs only its own keys; everything
  // else, undo above all, still reaches the app.
  const k = e as KeyboardEvent;
  // A paste has no key: none of these controls takes a paste, so it goes to the app.
  if (typeof k.key !== 'string') return false;
  return !(k.ctrlKey || k.metaKey) && (el.tagName === 'SELECT' || /^(Arrow|Home|End|Page|Tab| |Enter|Delete|Backspace)/.test(k.key));
}

function onKey(e: KeyboardEvent) {
  if (typing(e) || dialog.value) return;
  const mod = e.ctrlKey || e.metaKey;
  // Shift+i is İ on a Turkish keyboard, and toLowerCase() turns that into an i followed by a combining dot.
  const k = e.key === 'İ' ? 'i' : e.key.toLowerCase();
  const d = doc.value;
  const stop = () => e.preventDefault();
  // While an operation runs only the view can change: zoom, pan and the one-key look at the original.
  const busy = locked.value;
  if (mod) {
    if (busy && !['0', '1', '+', '=', '-'].includes(k)) return ['z', 'y', 'o', 'e', 'a', 'd', 'j', 'g'].includes(k) ? stop() : undefined;
    if (k === 'z') return stop(), e.shiftKey ? redo() : undo();
    if (k === 'y') return stop(), redo();
    if (k === 'o') return stop(), (dialog.value = { type: 'open' });
    if (!d) return;
    if (k === 'e') return stop(), (dialog.value = { type: 'export' });
    if (k === '0') return stop(), fitView();
    if (k === '1') return stop(), actualSize();
    if (k === '+' || k === '=') return stop(), zoomAt(1.25, viewport.value.w / 2, viewport.value.h / 2);
    if (k === '-') return stop(), zoomAt(0.8, viewport.value.w / 2, viewport.value.h / 2);
    if (k === 'a') return stop(), selectAll();
    // Text the user marked on the page is theirs to copy; otherwise Ctrl+C copies the picture.
    if (k === 'c' && !e.shiftKey && !e.altKey && !window.getSelection()?.toString()) return stop(), copyImage();
    if (k === 'd') return stop(), (selection.value = null);
    if (k === 'i' && e.shiftKey && selection.value) return stop(), (selection.value = invert(selection.value));
    const act = activeLayer.value;
    const i = d.layers.findIndex((l) => l.id === act);
    // With several layers picked the one-layer shortcuts are off, like their buttons; the browser must not take them either.
    if (pickedLayers.value.length > 1 && ['j', 'g', ']', '['].includes(k)) return stop();
    if (i < 0) return;
    if (k === 'j') return stop(), duplicateLayer(act!);
    if (k === 'g' && i > 0) return stop(), safely('Birleştirme', () => mergeDown(act!));
    if (k === ']' && i < d.layers.length - 1) return stop(), reorderLayer(act!, i + 1);
    if (k === '[' && i > 0) return stop(), reorderLayer(act!, i - 1);
    return;
  }
  if (e.altKey || !d) return;
  if (k === 'tab') return stop(), void (e.shiftKey ? (stripOpen.value = !stripOpen.value) : (panelOpen.value = !panelOpen.value));
  if (k === 'o') {
    if (!e.repeat) compare.value = { ...compare.value, peek: true };
    return;
  }
  if (busy) return;
  if (k === 'escape') {
    if (compare.value.mode !== 'off') compare.value = { ...compare.value, mode: 'off' };
    else selection.value = null;
    return;
  }
  if (k === '[' || k === ']') return void (brushSize.value = Math.max(4, Math.min(400, Math.round(brushSize.value * (k === ']' ? 1.2 : 1 / 1.2)))));
  const l = activeLayerObj.value;
  if (l && !l.locked && tool.value === 'move') {
    const step = e.shiftKey ? 10 : 1;
    const move: Record<string, [number, number]> = { arrowleft: [-step, 0], arrowright: [step, 0], arrowup: [0, -step], arrowdown: [0, step] };
    if (move[k]) {
      stop();
      patchLayer(l.id, { x: l.x + move[k][0], y: l.y + move[k][1] });
      return commitSoon('Katman taşındı', l.id + 'nudge');
    }
    if (k === 'delete' || k === 'backspace') return stop(), deleteLayers(pickedLayers.value);
  }
  if (TOOL_KEYS[k] && !e.shiftKey) tool.value = TOOL_KEYS[k];
}

function onKeyUp(e: KeyboardEvent) {
  if (e.key.toLowerCase() === 'o' && compare.value.peek) compare.value = { ...compare.value, peek: false };
}

/** True for a box in the side panel where an edit is described (not a text layer's own words). */
function describing(el: EventTarget | null): boolean {
  const n = el as HTMLElement | null;
  return !!n?.closest?.('.props') && n.tagName === 'TEXTAREA' && n.getAttribute('aria-label') !== 'Metin içeriği';
}

function onPaste(e: ClipboardEvent) {
  if (dialog.value || locked.value) return;
  const file = Array.from(e.clipboardData?.files ?? []).find((f) => f.type.startsWith('image/'));
  // A pasted picture has no name of its own; browsers call every one of them "image.png".
  const name = file && (!file.name || /^image\.\w+$/i.test(file.name) ? 'Yapıştırılan görsel' : file.name);
  // Pasted while an edit is being written, a picture is a reference for that edit. Office programs put a picture
  // of copied text next to the text itself, so a paste that carries text goes in as text.
  const text = e.clipboardData?.getData('text/plain').trim() ?? '';
  if (file && name && !text && project.value && describing(e.target)) {
    e.preventDefault();
    runTask('Referans ekleniyor', async () => void ((await addReference(file, name)) && toast('Referans eklendi.')));
    return;
  }
  if (typing(e)) return;
  if (file && name) {
    e.preventDefault();
    incomingImage(file, name);
    return;
  }
  if (/^https:\/\/\S+$/.test(text)) {
    e.preventDefault();
    runTask('Fotoğraf açılıyor', (t) => openUrl(text, t));
  }
}

function Welcome() {
  const [recent, setRecent] = useState<ProjectSummary[]>([]);
  useEffect(() => {
    listProjects().then((l) => setRecent(l.slice(0, 4)));
  }, []);
  const pick = async () => {
    const [f] = await pickFiles('image/*', false);
    if (f) runTask('Fotoğraf açılıyor', () => openFile(f, f.name));
  };
  return (
    <div class="welcome">
      <div class="actions">
        <Btn kind="accent" icon="image" onClick={() => (dialog.value = { type: 'open' })}>
          Higgsfield'den seç
        </Btn>
        <Btn kind="solid" icon="upload" onClick={pick}>
          Bilgisayardan yükle
        </Btn>
      </div>
      <p class="dim">
        <Icon name="link" size={15} /> Fotoğrafı sürükleyip bırakabilir, bir görseli ya da adresini yapıştırabilirsin
      </p>
      {recent.length > 0 && (
        <div class="recent">
          {recent.map((r) => (
            <button type="button" onClick={() => openProject(r.id)} data-tip={r.name}>
              {r.thumb && <img src={r.thumb} alt={r.name} />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function App() {
  useEffect(() => {
    initTheme();
    initPersist();
    refreshBalance();
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('paste', onPaste);
    const blur = () => compare.value.peek && (compare.value = { ...compare.value, peek: false });
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('paste', onPaste);
      window.removeEventListener('blur', blur);
    };
  }, []);
  const has = !!project.value && !!doc.value;
  const panel = panelOpen.value;
  const hist = stripOpen.value;
  return (
    <div class={`app ${has ? '' : 'blank'} ${panel ? '' : 'nopanel'} ${hist ? '' : 'nostrip'}`}>
      <TopBar />
      <Toolbar />
      <main class="stage">
        <Workspace />
        {!has && <Welcome />}
        <Status />
        {has && (
          <div class="corner">
            <StorageNote />
            <span class="dim mono">
              {doc.value!.w}×{doc.value!.h}
            </span>
            <Btn icon="strip" active={hist} tip={hist ? 'Sürümleri gizle' : 'Sürümleri göster'} keys="Shift+Tab" onClick={() => (stripOpen.value = !hist)} />
            <Btn icon="panel" active={panel} tip={panel ? 'Paneli gizle' : 'Paneli göster'} keys="Tab" onClick={() => (panelOpen.value = !panel)} />
          </div>
        )}
      </main>
      {has && panel && (
        <aside class="side" {...frozen()}>
          <div class="props">
            <Properties />
          </div>
          <Layers />
        </aside>
      )}
      {hist && <History />}
      <Dialogs />
      <Tooltips />
    </div>
  );
}

export { editingText };
