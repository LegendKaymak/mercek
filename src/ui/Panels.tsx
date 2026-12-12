// The properties panel. Its content follows the active tool.
import { useEffect, useState } from 'preact/hooks';
import { RATIOS, nearestRatio } from '../img/composite';
import { bbox, feather, grow, invert, rectMask } from '../img/mask';
import { FONTS, isPlain, type Layer, type RefRole } from '../app/model';
import {
  canDetectText, cutoutParams, detectText, expand, expandParams, foundTexts, frameEdit, frameParams, genCount, genQuality, keepSelectionOnly,
  layerOutline, markedCopy, planExpand, planRegion, PROMPTS, regionEdit, regionParams, removeBackground, selBox, settleBox, settleLayer, settleThinking, textLayerFor, addTextLayer, type FoundText, type Quality,
} from '../app/ops';
import { fitResolution, IMAGE_MODELS, imageModel, missing, refRoom, setImageModel, sizeLabel } from '../app/models';
import { addReference, MAX_REFS, patchReference, recolorLocal, removeReference, selectionToLayer, setCompareReference } from '../app/media';
import {
  activeLayerObj, brushSize, commit, commitSoon, compare, compareRef, doc, editingText, expandFrame, fitView, flatten, locked, patchLayer, project, runTask, safely, selectAll, selection, selMode,
  strip, tolerance, tool, toast,
} from '../app/store';
import { Btn, CostButton, Field, pickFiles, Section, Segmented, Slider, type QuoteReq } from './common';
import { diffNote, diffStats, pickedText } from './Workspace';

/** The image model every paid edit goes to. Shared by the panel and the export dialog. */
export function ImageModelPick() {
  return (
    <Field label="Görsel modeli">
      <select value={imageModel.value.id} disabled={locked.value} onChange={(e) => setImageModel(e.currentTarget.value)}>
        {IMAGE_MODELS.map((m) => (
          <option value={m.id}>{m.name}</option>
        ))}
      </select>
    </Field>
  );
}

/** Says why a button below it cannot run with the chosen model. */
function Lacks({ why }: { why: string }) {
  return why ? <p class="warn">{why}</p> : null;
}

function GenSettings({ quality = true }: { quality?: boolean }) {
  const m = imageModel.value;
  return (
    <div class="row gen">
      <Field label="Seçenek">
        <Segmented value={genCount.value} onChange={(v) => (genCount.value = v)} options={[{ value: 1, label: '1' }, { value: 2, label: '2' }, { value: 4, label: '4' }]} />
      </Field>
      {quality && (
        <Field label="Kalite">
          <Segmented<Quality> value={fitResolution(genQuality.value, m) as Quality} onChange={(v) => (genQuality.value = v)} options={(['1k', '2k', '4k'] as Quality[]).filter((q) => m.resolutions.includes(q)).map((q) => ({ value: q, label: sizeLabel(q) }))} />
        </Field>
      )}
    </div>
  );
}

const addRefs = async () => {
  const files = await pickFiles('image/*', true);
  for (const f of files) await addReference(f, f.name).catch((e) => toast(e.message, 'error'));
};

/**
 * The reference images of the edit below it. A click turns one off for now;
 * `room` is how many the request can still carry.
 */
function RefStrip({ room }: { room: number }) {
  const refs = project.value!.refs;
  if (!refs.length)
    return (
      <Btn kind="solid" class="wide" icon="image" tip="Modele örnek olacak bir görsel. Kopyaladığın görseli Ctrl+V ile de yapıştırabilirsin" onClick={addRefs}>
        Referans görsel ekle
      </Btn>
    );
  let used = 0;
  return (
    <div class="refstrip" role="group" aria-label="Referans görseller">
      {refs.map((r) => {
        const on = r.active && used < room;
        if (r.active) used++;
        const tip = !r.active ? 'Kullanılmıyor, açmak için tıkla' : on ? 'Bu düzenlemede kullanılacak, kapatmak için tıkla' : `${imageModel.value.name} burada en fazla ${room} referans alıyor`;
        return (
          <button type="button" class={on ? '' : 'off'} data-tip={tip} aria-label={`${r.name}. ${tip}`} aria-pressed={on} onClick={() => patchReference(r.id, { active: !r.active })}>
            <img src={r.thumb} alt="" />
          </button>
        );
      })}
      <Btn kind="solid" icon="plus" tip="Referans görsel ekle. Kopyaladığın görseli Ctrl+V ile de yapıştırabilirsin" disabled={refs.length >= MAX_REFS} onClick={addRefs} />
      <Btn icon="refs" tip="Referansların türünü seç ya da sil" keys="R" onClick={() => (tool.value = 'refs')} />
    </div>
  );
}

type SelOp = 'remove' | 'replace' | 'color' | 'size' | 'move' | 'custom';

function SelectionOps() {
  const d = doc.value!;
  const box = selBox.value;
  const [op, setOp] = useState<SelOp>('remove');
  const [what, setWhat] = useState('');
  const [hex, setHex] = useState('#d81b3c');
  const [strength, setStrength] = useState(100);
  const [pct, setPct] = useState(130);
  const [where, setWhere] = useState('');
  const [custom, setCustom] = useState('');
  if (!box) return null;
  const count = genCount.value;
  const extra = op === 'size' && pct > 100 ? Math.round((Math.max(box.w, box.h) * (pct - 100)) / 200) : 0;
  const plan = planRegion(d, box, extra);
  // Everything here but "Taşı" works through a mask.
  const noMask = op === 'move' ? '' : missing('mask');
  const region: QuoteReq[] | null = noMask ? null : [{ kind: 'image', params: regionParams(plan), count }];
  const frame: QuoteReq[] = [{ kind: 'image', params: frameParams(d), count }];
  const edit = (title: string, label: string, prompt: string) => (units: number[], counts: number[]) =>
    runTask(title, (t) => regionEdit(t, { label, prompt, approved: units[0], count: counts[0], extraGrow: extra, refs: op !== 'remove' }));
  const validHex = /^#[0-9a-f]{6}$/i.test(hex);
  return (
    <Section title="Seçili alan">
      <div class="chips three">
        {(
          [
            ['remove', 'Kaldır'], ['replace', 'Değiştir'], ['color', 'Renk'], ['size', 'Boyut'], ['move', 'Taşı'], ['custom', 'Özel'],
          ] as [SelOp, string][]
        ).map(([k, label]) => (
          <button type="button" class={op === k ? 'on' : ''} onClick={() => setOp(k)}>
            {label}
          </button>
        ))}
      </div>
      {op === 'replace' && <textarea rows={2} placeholder="Yerine ne gelsin? Örn. seramik bir vazo" value={what} onInput={(e) => setWhat(e.currentTarget.value)} />}
      {op === 'color' && (
        <>
          <div class="row">
            <input type="color" value={validHex ? hex : '#000000'} onInput={(e) => setHex(e.currentTarget.value)} aria-label="Renk seç" />
            <input type="text" class="mono" value={hex} maxLength={7} onInput={(e) => setHex(e.currentTarget.value.startsWith('#') ? e.currentTarget.value : '#' + e.currentTarget.value)} aria-label="HEX kodu" />
          </div>
          <Slider label="Güç" value={strength} min={10} max={100} unit="%" onInput={setStrength} />
          <Btn kind="solid" class="wide" disabled={!validHex} onClick={() => safely('Boyama', () => recolorLocal(hex, strength / 100))} tip="Işık ve gölge korunur, kredi harcamaz">
            Ücretsiz boya
          </Btn>
        </>
      )}
      {op === 'size' && <Slider label="Boyut" value={pct} min={40} max={200} step={5} unit="%" onInput={setPct} />}
      {op === 'move' && <textarea rows={2} placeholder="Nereye? Örn. masanın sol kenarına taşı" value={where} onInput={(e) => setWhere(e.currentTarget.value)} />}
      {op === 'custom' && <textarea rows={3} placeholder="Bu alanda ne değişsin?" value={custom} onInput={(e) => setCustom(e.currentTarget.value)} />}
      <GenSettings />
      {op !== 'remove' && !noMask && <RefStrip room={op === 'move' ? refRoom(false, 2) : refRoom(true)} />}
      <Lacks why={noMask} />
      {op === 'remove' && <CostButton requests={region} label="kaldır" disabled={noMask} onRun={edit('Nesne kaldırma', 'Nesne kaldırıldı', PROMPTS.remove)} />}
      {op === 'replace' && <CostButton requests={region} label="değiştir" disabled={noMask || (!what.trim() && 'Yerine geleni yaz')} onRun={edit('Nesne değiştirme', 'Nesne değişti', PROMPTS.replace(what.trim()))} />}
      {op === 'color' && <CostButton requests={region} label="yapay zeka ile boya" disabled={noMask || (!validHex && 'Geçerli bir HEX kodu gir')} onRun={edit('Renk değiştirme', 'Renk değişti', PROMPTS.recolor(hex))} />}
      {op === 'size' && <CostButton requests={region} label="boyutlandır" disabled={noMask || (pct === 100 && 'Boyutu değiştir')} onRun={edit('Boyutlandırma', 'Boyut değişti', PROMPTS.resize(pct))} />}
      {op === 'custom' && <CostButton requests={region} label="uygula" disabled={noMask || (!custom.trim() && 'Ne değişeceğini yaz')} onRun={edit('Bölge düzenleme', 'Bölge düzenlendi', PROMPTS.custom(custom.trim()))} />}
      {op === 'move' && (
        <CostButton
          requests={frame}
          label="taşı"
          disabled={!where.trim() && 'Nereye taşınacağını yaz'}
          onRun={(units, counts) =>
            runTask('Nesne taşıma', async (t) => {
              const flat = await flatten(d);
              // The model sees the object marked on a second copy; afterwards only the pixels that really changed are taken.
              return frameEdit(t, { label: 'Nesne taşındı', prompt: PROMPTS.move(where.trim()), approved: units[0], count: counts[0], keep: 'changes', extraMedia: markedCopy(flat, selection.value!) });
            })
          }
        />
      )}
      <div class="row">
        <Btn kind="solid" class="grow" onClick={() => safely('Katmana kesme', () => selectionToLayer(true))} tip="Seçimi yeni katmana keser, kredi harcamaz">
          Katmana kes
        </Btn>
        <Btn kind="solid" class="grow" onClick={() => safely('Katmana kopyalama', () => selectionToLayer(false))} tip="Seçimi yeni katmana kopyalar, kredi harcamaz">
          Katmana kopyala
        </Btn>
      </div>
    </Section>
  );
}

function SelectionPanel() {
  const d = doc.value!;
  const t = tool.value;
  const sel = selection.value;
  const set = (fn: () => any) => () => (selection.value = fn());
  return (
    <>
      <Section title={t === 'object' ? 'Nesne seç' : t === 'brush' ? 'Fırça ile seç' : t === 'rect' ? 'Dikdörtgen seç' : 'Kement ile seç'}>
        <Segmented
          value={selMode.value}
          onChange={(v) => (selMode.value = v)}
          options={[
            { value: 'replace', label: 'Yeni' },
            { value: 'add', label: 'Ekle', tip: 'Shift basılıyken de ekler' },
            { value: 'subtract', label: 'Çıkar', tip: 'Alt basılıyken de çıkarır' },
          ]}
        />
        {t === 'brush' && <Slider label="Fırça" value={brushSize.value} min={4} max={400} unit=" px" onInput={(v) => (brushSize.value = v)} />}
        {t === 'object' && <Slider label="Tolerans" value={tolerance.value} min={8} max={90} onInput={(v) => (tolerance.value = v)} />}
        <div class="grid3">
          <Btn kind="solid" tip="Tümünü seç" keys="Ctrl+A" onClick={selectAll}>
            Tümü
          </Btn>
          <Btn kind="solid" tip="Seçimi ters çevir" keys="Ctrl+Shift+I" disabled={!sel} onClick={set(() => invert(sel!))}>
            Ters
          </Btn>
          <Btn kind="solid" tip="Seçimi kaldır" keys="Ctrl+D" disabled={!sel} onClick={set(() => null)}>
            Temizle
          </Btn>
          <Btn kind="solid" tip="Seçimi genişlet" disabled={!sel} onClick={set(() => grow(sel!, Math.max(3, Math.max(d.w, d.h) / 250)))}>
            Genişlet
          </Btn>
          <Btn kind="solid" tip="Seçimi daralt" disabled={!sel} onClick={set(() => grow(sel!, -Math.max(3, Math.max(d.w, d.h) / 250)))}>
            Daralt
          </Btn>
          <Btn kind="solid" tip="Kenarı yumuşat" disabled={!sel} onClick={set(() => feather(sel!, Math.max(2, Math.max(d.w, d.h) / 400)))}>
            Yumuşat
          </Btn>
        </div>
      </Section>
      {sel && <SelectionOps />}
    </>
  );
}

function TextFields({ l }: { l: Layer }) {
  const t = l.text!;
  const set = (patch: Partial<typeof t>, key: string) => {
    patchLayer(l.id, { text: { ...t, ...patch }, ...(patch.content != null ? { name: patch.content.replace(/\s+/g, ' ').trim() || 'Metin' } : {}) });
    commitSoon('Metin düzenlendi', l.id + key);
  };
  return (
    <>
      <textarea rows={2} value={t.content} onInput={(e) => set({ content: e.currentTarget.value }, 'c')} aria-label="Metin içeriği" />
      <div class="row">
        <select value={t.font} onChange={(e) => set({ font: e.currentTarget.value }, 'f')} aria-label="Yazı tipi" style={{ fontFamily: `"${t.font}"` }}>
          {FONTS.map((f) => (
            <option value={f}>{f}</option>
          ))}
        </select>
        <input type="color" value={t.color} onInput={(e) => set({ color: e.currentTarget.value }, 'k')} aria-label="Metin rengi" />
      </div>
      <Slider label="Boyut" value={t.size} min={8} max={Math.max(400, t.size)} unit=" px" onInput={(v) => set({ size: v }, 's')} />
      <Slider label="Harf aralığı" value={t.spacing} min={-10} max={60} unit=" px" onInput={(v) => set({ spacing: v }, 'a')} />
      <div class="row">
        <Segmented value={t.weight >= 600 ? 'b' : 'n'} onChange={(v) => set({ weight: v === 'b' ? 700 : 400 }, 'w')} options={[{ value: 'n', label: 'Normal' }, { value: 'b', label: 'Kalın' }]} />
        <Btn kind="solid" active={t.italic} tip="İtalik" onClick={() => set({ italic: !t.italic }, 'i')}>
          <i>İ</i>
        </Btn>
        <Btn kind="solid" tip="Büyük harfe çevir (Türkçe kurallarıyla)" onClick={() => set({ content: t.content.toLocaleUpperCase('tr') }, 'u')}>
          AA
        </Btn>
      </div>
      <div class="row">
        {(['left', 'center', 'right'] as const).map((a) => (
          <Btn kind="solid" active={t.align === a} icon={a === 'left' ? 'alignL' : a === 'center' ? 'alignC' : 'alignR'} tip={a === 'left' ? 'Sola hizala' : a === 'center' ? 'Ortala' : 'Sağa hizala'} onClick={() => set({ align: a }, 'h')} />
        ))}
      </div>
    </>
  );
}

const addText = () => {
  const nl = addTextLayer();
  if (nl) editingText.value = nl.id;
};

function LayerProps() {
  const l = activeLayerObj.value;
  const d = doc.value!;
  if (!l) return <p class="empty">Katman seçili değil</p>;
  const set = (patch: Partial<Layer>, key: string) => {
    patchLayer(l.id, patch);
    commitSoon('Katman değişti', l.id + key);
  };
  return (
    <>
      <Section title={l.name}>
        <Slider label="Opaklık" value={Math.round(l.opacity * 100)} min={0} max={100} unit="%" onInput={(v) => set({ opacity: v / 100 }, 'o')} />
        <Slider label="Boyut" value={Math.round(l.scale * 100)} min={5} max={400} unit="%" onInput={(v) => set({ scale: v / 100 }, 's')} />
        <Slider label="Açı" value={Math.round(l.rot)} min={0} max={359} unit="°" onInput={(v) => set({ rot: v }, 'r')} />
        <div class="row end">
          <Field label="X">
            <input type="number" value={Math.round(l.x)} onInput={(e) => set({ x: Number(e.currentTarget.value) }, 'x')} />
          </Field>
          <Field label="Y">
            <input type="number" value={Math.round(l.y)} onInput={(e) => set({ y: Number(e.currentTarget.value) }, 'y')} />
          </Field>
          <Btn kind="solid" tip="Fotoğrafın ortasına al" icon="center" onClick={() => set({ x: d.w / 2, y: d.h / 2 }, 'c')} />
        </div>
      </Section>
      {l.kind === 'text' && (
        <Section title="Metin">
          <TextFields l={l} />
        </Section>
      )}
      {d.layers.length > 1 && !isPlain(l, d) && !selection.value && (
        <Section title="Bu katmanı düzenle">
          <Btn
            kind="solid"
            class="wide"
            icon="object"
            tip="Katmanın kapladığı alanı seçer. Kaldır, değiştir, renk ve diğer işlemler açılır, kredi harcamaz"
            onClick={() =>
              safely('Seçim', async () => {
                const now = doc.value;
                const layer = now?.layers.find((x) => x.id === l.id);
                if (!now || !layer) return;
                const outline = await layerOutline(layer, now);
                if (!bbox(outline)) return toast('Katman fotoğrafın dışında kalıyor.');
                selection.value = outline;
              })
            }
          >
            Katmanı seç
          </Btn>
        </Section>
      )}
      {d.layers.length > 1 && !isPlain(l, d) && <Settle l={l} />}
    </>
  );
}

/** Relights a layer for the place it was dragged to and gives it a shadow there. */
function Settle({ l }: { l: Layer }) {
  const d = doc.value!;
  const [note, setNote] = useState('');
  const text = l.kind === 'text';
  const noMask = missing('mask');
  return (
    <Section title="Sahneye oturt">
      <textarea
        rows={2}
        placeholder={text ? 'Nasıl dursun? (isteğe bağlı) Örn. duvara boyanmış, neon tabela, afiş' : 'Nasıl otursun? (isteğe bağlı) Örn. ışık pencereden, soldan vursun'}
        value={note}
        onInput={(e) => setNote(e.currentTarget.value)}
      />
      <GenSettings />
      {!noMask && <RefStrip room={refRoom(true)} />}
      <Lacks why={noMask} />
      <CostButton
        requests={noMask ? null : [{ kind: 'image', params: regionParams(planRegion(d, settleBox(l, d)), settleThinking(l)), count: genCount.value }]}
        label="sahneye oturt"
        disabled={noMask || ((!l.visible || l.opacity <= 0) && 'Katman gizli, önce görünür yap')}
        tip={text ? 'Yazıyı sahnenin gerçek bir parçası yapar. Sonuç üste ayrı katman olarak gelir, yazı katmanı gizlenir' : 'Katmanı bulunduğu yerin ışığına uydurur, gölgesini ekler. Sonuç üste ayrı katman olarak gelir'}
        onRun={(u, c) => runTask('Sahneye oturtma', (t) => settleLayer(t, l.id, u[0], c[0], note))}
      />
    </Section>
  );
}

function TextPanel() {
  const d = doc.value!;
  const l = activeLayerObj.value;
  const box = selBox.value;
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [detect, setDetect] = useState(false);
  useEffect(() => {
    canDetectText().then(setDetect);
  }, []);
  useEffect(() => {
    if (pickedText.value) setFrom(pickedText.value);
  }, [pickedText.value]);
  const found = foundTexts.value;
  const noMask = missing('mask');
  const req = box && !noMask ? [{ kind: 'image' as const, params: regionParams(planRegion(d, box), 'high'), count: genCount.value }] : null;
  const toLayer = (f: FoundText) => (units: number[], counts: number[]) => {
    selection.value = rectMask(d.w, d.h, f.box);
    return runTask('Yazıyı katmana çevirme', (t) =>
      regionEdit(t, {
        label: 'Yazı katmana çevrildi',
        prompt: PROMPTS.eraseText,
        approved: units[0],
        count: counts[0],
        refs: false,
        after: (nd) => {
          nd.layers.push(textLayerFor(f));
        },
      }),
    ).then((ok) => {
      if (ok) foundTexts.value = (foundTexts.value ?? []).filter((x) => x !== f);
    });
  };
  return (
    <>
      {l?.kind === 'text' ? (
        <Section title="Metin" action={<Btn icon="plus" tip="Yeni metin ekle" onClick={addText} />}>
          <TextFields l={l} />
        </Section>
      ) : (
        <Section title="Metin">
          <Btn kind="solid" class="wide" icon="plus" onClick={addText}>
            Metin ekle
          </Btn>
        </Section>
      )}
      <Section title="Fotoğraftaki yazıyı değiştir">
        {!box && <p class="hint">Yazının üstünde sürükleyerek alanı işaretle</p>}
        <input type="text" placeholder="Eski yazı (isteğe bağlı)" value={from} onInput={(e) => setFrom(e.currentTarget.value)} />
        <input type="text" placeholder="Yeni yazı. Örn. VİŞNE" value={to} onInput={(e) => setTo(e.currentTarget.value)} />
        <GenSettings quality={false} />
        {!noMask && <RefStrip room={refRoom(true)} />}
        <Lacks why={noMask} />
        <CostButton
          requests={req}
          label="yazıyı değiştir"
          disabled={noMask || (!box ? 'Önce yazıyı işaretle' : !to.trim() && 'Yeni yazıyı gir')}
          onRun={(units, counts) => runTask('Yazı değiştirme', (t) => regionEdit(t, { label: 'Yazı değişti', prompt: PROMPTS.text(from.trim(), to.trim()), approved: units[0], count: counts[0], thinking: 'high' }))}
        />
      </Section>
      {detect && (
        <Section title="Yazıları bul">
          <Btn kind="solid" class="wide" icon="wand" tip="Claude fotoğrafı okur. Higgsfield kredisi harcamaz, Claude kullanımından düşer" onClick={() => runTask('Yazı algılama', detectText)}>
            Yazıları algıla
          </Btn>
          {found && !found.length && <p class="hint">Yazı bulunamadı</p>}
          {found?.map((f) => (
            <div class="found">
              <button type="button" class="link" onClick={() => ((selection.value = rectMask(d.w, d.h, f.box)), setFrom(f.text))}>
                {f.text}
              </button>
              <CostButton requests={noMask ? null : [{ kind: 'image', params: regionParams(planRegion(d, f.box)), count: 1 }]} label="katmana çevir" disabled={noMask} onRun={toLayer(f)} />
            </div>
          ))}
        </Section>
      )}
    </>
  );
}

const TIMES: [string, string][] = [
  ['', 'Aynı kalsın'], ['sunrise, with warm low light and long shadows', 'Gün doğumu'], ['bright midday with the sun high', 'Öğle'],
  ['golden hour shortly before sunset', 'Altın saat'], ['blue hour just after sunset', 'Mavi saat'], ['night, lit by the light sources that belong in the scene', 'Gece'],
];
const SEASONS: [string, string][] = [
  ['', 'Aynı kalsın'], ['spring, with fresh green and blossoms', 'İlkbahar'], ['summer, with strong sun and full foliage', 'Yaz'],
  ['autumn, with yellow and red leaves', 'Sonbahar'], ['winter, with snow and cold light', 'Kış'],
];
const ANGLES: [string, string][] = [
  ['', 'Aynı kalsın'], ['a low angle looking up', 'Alçak açı'], ['a high angle looking down', 'Yüksek açı'], ["a bird's-eye view from directly above", 'Kuş bakışı'],
  ['a close-up', 'Yakın plan'], ['a wider shot that shows more of the surroundings', 'Geniş açı'], ['45 degrees to the left', 'Soldan 45°'], ['45 degrees to the right', 'Sağdan 45°'],
];
const LIGHTS: [string, string][] = [
  ['', 'Aynı kalsın'], ['soft, even studio light', 'Yumuşak stüdyo'], ['hard light from the side with deep shadows', 'Sert yan ışık'], ['backlight that rims the subject', 'Arkadan ışık'],
  ['coloured neon light', 'Neon'], ['warm candle light', 'Mum ışığı'], ['flat overcast daylight', 'Bulutlu gün'],
];

function Pick({ label, value, options, onChange }: { label: string; value: string; options: [string, string][]; onChange: (v: string) => void }) {
  return (
    <Field label={label}>
      <select value={value} onChange={(e) => onChange(e.currentTarget.value)}>
        {options.map(([v, l]) => (
          <option value={v}>{l}</option>
        ))}
      </select>
    </Field>
  );
}

function ScenePanel() {
  const d = doc.value!;
  const sel = selection.value;
  const [bg, setBg] = useState('');
  const [keep, setKeep] = useState(true);
  const [time, setTime] = useState('');
  const [season, setSeason] = useState('');
  const [angle, setAngle] = useState('');
  const [light, setLight] = useState('');
  const [more, setMore] = useState('');
  const count = genCount.value;
  const frame: QuoteReq[] = [{ kind: 'image', params: frameParams(d), count }];
  const noCutout = missing('transparent');
  const parts = [
    time && `Change the time of day to ${time}`,
    season && `Change the season to ${season}`,
    light && `Relight the scene with ${light}`,
    angle && `Show the same scene and subject from ${angle}`,
    more.trim(),
  ].filter(Boolean);
  return (
    <>
      <Section title="Arka plan">
        <Lacks why={noCutout} />
        <CostButton requests={noCutout ? null : [{ kind: 'image', params: cutoutParams(d), count: 1 }]} label="arka planı kaldır" disabled={noCutout} onRun={(u) => runTask('Arka plan kaldırma', (t) => removeBackground(t, u[0]))} />
        {sel && (
          <Btn kind="solid" class="wide" onClick={() => safely('Silme', keepSelectionOnly)} tip="Seçili alan kalır, gerisi şeffaf olur. Kredi harcamaz">
            Seçim dışını ücretsiz sil
          </Btn>
        )}
        <textarea rows={2} placeholder="Yeni arka plan. Örn. sisli bir orman" value={bg} onInput={(e) => setBg(e.currentTarget.value)} />
        {sel && (
          <label class="check">
            <input type="checkbox" checked={keep} onChange={(e) => setKeep(e.currentTarget.checked)} />
            Seçili alan aynen kalsın
          </label>
        )}
        <RefStrip room={refRoom(false)} />
        <CostButton
          requests={frame}
          label="arka planı değiştir"
          disabled={!bg.trim() && 'Yeni arka planı yaz'}
          onRun={(u, c) => runTask('Arka plan değiştirme', (t) => frameEdit(t, { label: 'Arka plan değişti', prompt: PROMPTS.background(bg.trim()), approved: u[0], count: c[0], keep: sel && keep ? 'selection' : undefined }))}
        />
      </Section>
      <Section title="Sahne">
        <div class="grid2">
          <Pick label="Günün saati" value={time} options={TIMES} onChange={setTime} />
          <Pick label="Mevsim" value={season} options={SEASONS} onChange={setSeason} />
          <Pick label="Kamera açısı" value={angle} options={ANGLES} onChange={setAngle} />
          <Pick label="Işık" value={light} options={LIGHTS} onChange={setLight} />
        </div>
        <textarea rows={2} placeholder="Ek not (isteğe bağlı)" value={more} onInput={(e) => setMore(e.currentTarget.value)} />
        <GenSettings />
        <RefStrip room={refRoom(false)} />
        <CostButton
          requests={frame}
          label="sahneyi değiştir"
          disabled={!parts.length && 'Bir değişiklik seç'}
          onRun={(u, c) => runTask('Sahne değiştirme', (t) => frameEdit(t, { label: 'Sahne değişti', prompt: PROMPTS.scene(parts.join('. ')), approved: u[0], count: c[0] }))}
        />
      </Section>
    </>
  );
}

function ExpandPanel() {
  const d = doc.value!;
  const current = nearestRatio(d.w, d.h);
  const [ratio, setRatio] = useState(() => (current.exact && current.name === '16:9' ? '1:1' : '16:9'));
  const [ax, setAx] = useState(0.5);
  const [ay, setAy] = useState(0.5);
  const [extra, setExtra] = useState(0);
  const [hint, setHint] = useState('');
  const noMask = missing('mask');
  // Only the shapes the chosen model can make are on offer.
  const shapes = RATIOS.filter((x) => imageModel.value.ratios.includes(x[0]));
  const r = shapes.find((x) => x[0] === ratio) ?? shapes[0];
  const plan = planExpand(d, r, ax, ay, extra / 100);
  const grows = plan.w > d.w + 1 || plan.h > d.h + 1;
  useEffect(() => {
    expandFrame.value = { x: -plan.x, y: -plan.y, w: plan.w, h: plan.h };
    return () => (expandFrame.value = null);
  }, [plan.x, plan.y, plan.w, plan.h]);
  return (
    <Section title="Kadrajı genişlet">
      <div class="chips ratios">
        {shapes.map(([name]) => (
          <button type="button" class={r[0] === name ? 'on' : ''} onClick={() => setRatio(name)}>
            {name}
          </button>
        ))}
      </div>
      <div class="row">
        <div class="anchor" role="group" aria-label="Fotoğrafın yeni kadrajdaki yeri">
          {[0, 0.5, 1].map((y) =>
            [0, 0.5, 1].map((x) => (
              <button type="button" class={ax === x && ay === y ? 'on' : ''} aria-label={`${['Üst', 'Orta', 'Alt'][y * 2]} ${['sol', 'orta', 'sağ'][x * 2]}`} aria-pressed={ax === x && ay === y} onClick={() => (setAx(x), setAy(y))} />
            )),
          )}
        </div>
        <div class="grow">
          <Slider label="Ek pay" value={extra} min={0} max={60} step={5} unit="%" onInput={setExtra} />
          <p class="dim mono">
            {d.w}×{d.h} → {plan.w}×{plan.h}
          </p>
        </div>
      </div>
      <textarea rows={2} placeholder="Yeni alanda ne olsun? (isteğe bağlı)" value={hint} onInput={(e) => setHint(e.currentTarget.value)} />
      <GenSettings quality={false} />
      {!noMask && <RefStrip room={refRoom(true)} />}
      <Lacks why={noMask.replace('seçili alanı düzenleyemiyor', 'kadrajı genişletemiyor')} />
      <CostButton
        requests={noMask ? null : [{ kind: 'image', params: expandParams(plan), count: genCount.value }]}
        label="genişlet"
        disabled={noMask || (!grows && 'Bu oranda eklenecek alan yok')}
        onRun={(u, c) => runTask('Kadraj genişletme', (t) => expand(t, plan, u[0], c[0], hint))}
      />
    </Section>
  );
}

function ComparePanel() {
  const p = project.value!;
  const cmp = compare.value;
  const nodes = strip.value;
  const stats = diffStats.value;
  const mode = (m: typeof cmp.mode) => {
    const refit = (m === 'side') !== (cmp.mode === 'side');
    compare.value = { ...cmp, mode: m, a: cmp.a || p.root };
    // Side by side halves the room for each picture.
    if (refit) fitView();
  };
  return (
    <Section title="Karşılaştır">
      <Segmented
        value={cmp.mode}
        onChange={mode}
        options={[
          { value: 'off', label: 'Kapalı' },
          { value: 'slider', label: 'Sürgü' },
          { value: 'side', label: 'Yan yana' },
          { value: 'diff', label: 'Fark' },
        ]}
      />
      <Field label="Önce">
        <select value={cmp.a || p.root} onChange={(e) => (compare.value = { ...cmp, a: e.currentTarget.value })}>
          {nodes.map((n, i) => (
            <option value={n.id}>
              {i + 1}. {n.label}
            </option>
          ))}
          {compareRef.value && <option value="ref">Referans fotoğraf</option>}
        </select>
      </Field>
      <Btn
        kind="solid"
        class="wide"
        icon="upload"
        onClick={async () => {
          const [f] = await pickFiles('image/*', false);
          if (f) setCompareReference(f).catch((e) => toast(e.message, 'error'));
        }}
      >
        Referans fotoğraf yükle
      </Btn>
      {cmp.mode === 'diff' && diffNote.value && <p class="stat">{diffNote.value}</p>}
      {cmp.mode === 'diff' && stats && !diffNote.value && (
        <p class="stat">
          Piksellerin <b>%{(stats.changed * 100).toLocaleString('tr-TR', { maximumFractionDigits: 1 })}</b> kadarı değişti
        </p>
      )}
      <p class="hint">
        Orijinali görmek için <kbd>O</kbd> tuşunu basılı tut
      </p>
    </Section>
  );
}

const ROLES: RefRole[] = ['ürün', 'nesne', 'karakter', 'stil'];

function RefsPanel() {
  const p = project.value!;
  const add = addRefs;
  return (
    <Section title={`Referanslar ${p.refs.length}/${MAX_REFS}`} action={<Btn icon="plus" tip="Referans ekle" disabled={p.refs.length >= MAX_REFS} onClick={add} />}>
      {!p.refs.length && (
        <Btn kind="solid" class="wide" icon="upload" onClick={add}>
          Referans görsel ekle
        </Btn>
      )}
      <div class="refs">
        {p.refs.map((r) => (
          <div class={`ref ${r.active ? '' : 'off'}`}>
            <img src={r.thumb} alt={r.name} />
            <select value={r.role} onChange={(e) => patchReference(r.id, { role: e.currentTarget.value as RefRole })} aria-label="Referans türü">
              {ROLES.map((x) => (
                <option value={x}>{x[0].toLocaleUpperCase('tr') + x.slice(1)}</option>
              ))}
            </select>
            <Btn icon={r.active ? 'eye' : 'eyeOff'} tip={r.active ? 'Üretimlerde kullanılıyor' : 'Kullanılmıyor'} onClick={() => patchReference(r.id, { active: !r.active })} />
            <Btn icon="trash" tip="Referansı sil" onClick={() => removeReference(r.id)} />
          </div>
        ))}
      </div>
    </Section>
  );
}

export function Properties() {
  if (!doc.value || !project.value) return null;
  // Comparing and listing references ask nothing of a model.
  const paid = tool.value !== 'compare' && tool.value !== 'refs';
  return (
    <>
      {paid && (
        <div class="modelbar">
          <ImageModelPick />
        </div>
      )}
      <ToolPanel />
    </>
  );
}

function ToolPanel() {
  switch (tool.value) {
    case 'object':
    case 'brush':
    case 'rect':
    case 'lasso':
      return <SelectionPanel />;
    case 'text':
      return <TextPanel />;
    case 'scene':
      return <ScenePanel />;
    case 'expand':
      return <ExpandPanel />;
    case 'compare':
      return <ComparePanel />;
    case 'refs':
      return <RefsPanel />;
    default:
      return (
        <>
          <LayerProps />
          {selection.value && <SelectionOps />}
        </>
      );
  }
}

export { commit };
