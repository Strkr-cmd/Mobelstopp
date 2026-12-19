// Timeregistrering – Scriptable
// Velg sted (jobb) og periode → finner når du var til stede, spør om avbrudd og reise fra hjem,
// foreslår start/slutt (avrundet, nøyaktig tid vises) og lunsj per dag, og lager PDF og/eller regneark (.xlsx).

const CARTO_KEY = "cb1_5774_1_60e613c9d40ba7ccad030417"; // din CARTO-nøkkel (ikke del scriptet offentlig)
const RADIUS_JOBB = 100;       // meter rundt jobbstedet
const RADIUS_HJEM = 150;       // meter rundt hjem
const GAP_MIN = 10;            // fravær/besøk kortere enn dette (min) ignoreres – GPS-støy
const LUNSJ_GRENSE_MIN = 240;  // lunsj fylles automatisk inn ved mer enn 4 timer
const FRAVÆR_SOM_LUNSJ_MIN = 20; // er du borte minst så lenge uten å regne det med, settes lunsj til 0
const UKEDAG = ["søn", "man", "tir", "ons", "tor", "fre", "lør"];

// ==== LOGIKK START
const MIN = 60000;
const p = n => String(n).padStart(2, "0");
const hm = d => `${p(d.getHours())}:${p(d.getMinutes())}`;
const hmUt = (t, dato) => (dagStart(t) > dagStart(dato) ? "24:00" : hm(t));
const dm = d => `${p(d.getDate())}.${p(d.getMonth() + 1)}`;
const dmy = d => `${dm(d)}.${d.getFullYear()}`;
const varFmt = ms => {
  const m = Math.round(ms / MIN);
  return `${Math.floor(m / 60)}:${p(m % 60)}`;
};
// Lesbar tid: «40 min», «2 t», «3 t 58 min» (min = minutter, tidMs = millisekunder)
const tidTekst = m => {
  m = Math.round(m);
  const neg = m < 0;
  m = Math.abs(m);
  const h = Math.floor(m / 60);
  const r = m % 60;
  const t = h && r ? `${h} t ${r} min` : h ? `${h} t` : `${r} min`;
  return (neg ? "-" : "") + t;
};
const tidMs = ms => tidTekst(ms / MIN);
const kr = x => String(Math.round(x)).replace(/\B(?=(\d{3})+(?!\d))/g, " ") + " kr";
const dagStart = d => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const nesteDag = d => new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1);
const dagNøkkel = d => `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
const rund = (d, min) => {
  const m = d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60;
  const r = Math.round(m / min) * min;
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, r);
};
const medTid = (dag, t) => new Date(dag.getFullYear(), dag.getMonth(), dag.getDate(), t.getHours(), t.getMinutes());

const parseLoc = s => {
  const m = /(-?\d+(?:\.\d+)?)\D+?(-?\d+(?:\.\d+)?)/.exec(String(s || "").replace("geo:", ""));
  return m ? { lat: +m[1], lon: +m[2] } : null;
};
const dist = (a, b) => {
  const t = x => (x * Math.PI) / 180;
  const h =
    Math.sin(t(b.lat - a.lat) / 2) ** 2 +
    Math.cos(t(a.lat)) * Math.cos(t(b.lat)) * Math.sin(t(b.lon - a.lon) / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
};

// Leser besøk fra Timeline-JSON (liste av segmenter, eller { semanticSegments: [...] })
function lesBesøk(data) {
  const segs = Array.isArray(data) ? data : data.semanticSegments || [];
  const ut = [];
  for (const s of segs) {
    if (!s || !s.visit) continue;
    const tc = s.visit.topCandidate || {};
    const pl = tc.placeLocation;
    const loc = parseLoc(typeof pl === "string" ? pl : pl && pl.latLng);
    if (!loc) continue;
    const start = new Date(s.startTime);
    const end = new Date(s.endTime);
    if (isNaN(start) || isNaN(end) || end <= start) continue;
    ut.push({ start, end, loc });
  }
  return ut.sort((a, b) => a.start - b.start);
}

// Deler besøk ved midnatt slik at hver del tilhører én dag
function delVedMidnatt(visits) {
  const ut = [];
  for (const v of visits) {
    let s = v.start;
    while (s < v.end) {
      const m = nesteDag(s);
      const e = m < v.end ? m : v.end;
      ut.push({ start: s, end: e, loc: v.loc });
      s = e;
    }
  }
  return ut;
}

// Grupperer besøk til steder (for prikker på kartet)
function lagKlynger(visits, radius) {
  const kl = [];
  for (const v of visits) {
    let k = kl.find(k => dist(k.loc, v.loc) <= radius);
    if (!k) kl.push((k = { loc: v.loc, n: 0, ms: 0 }));
    k.n++;
    k.ms += v.end - v.start;
  }
  return kl.sort((a, b) => b.ms - a.ms);
}

// Finner dager med tilstedeværelse på jobbstedet, samt avbrudd og steder mellom hjem og jobb
function analyserDager(alle, jobb, hjem, fra, til) {
  const v = delVedMidnatt(alle);
  const erJobb = x => dist(jobb, x.loc) <= RADIUS_JOBB;
  const erHjem = x => !!hjem && dist(hjem, x.loc) <= RADIUS_HJEM;
  const perDag = {};
  for (const x of v) {
    if (!erJobb(x)) continue;
    const s = x.start < fra ? fra : x.start;
    const e = x.end > til ? til : x.end;
    if (e <= s) continue;
    (perDag[dagNøkkel(s)] = perDag[dagNøkkel(s)] || []).push({ s, e });
  }
  const dager = [];
  for (const k of Object.keys(perDag).sort()) {
    const rå = perDag[k].sort((a, b) => a.s - b.s);
    let blokker = [];
    for (const b of rå) {
      const sist = blokker[blokker.length - 1];
      if (sist && b.s - sist.e < GAP_MIN * MIN) sist.e = b.e > sist.e ? b.e : sist.e;
      else blokker.push({ s: b.s, e: b.e });
    }
    blokker = blokker.filter(b => b.e - b.s >= GAP_MIN * MIN);
    if (!blokker.length) continue;
    const dato = dagStart(blokker[0].s);
    const hull = [];
    for (let i = 1; i < blokker.length; i++) {
      const fraT = blokker[i - 1].e;
      const tilT = blokker[i].s;
      const steder = v.filter(
        x => x.start >= fraT - 2 * MIN && x.end <= +tilT + 2 * MIN && !erJobb(x) && x.end - x.start >= GAP_MIN * MIN
      );
      hull.push({ i: i - 1, fra: fraT, til: tilT, steder });
    }
    let før = null;
    const F = blokker[0].s;
    if (hjem) {
      const hjemBesøk = v
        .filter(x => erHjem(x) && x.end <= +F + 5 * MIN && x.end >= F - 8 * 3600000)
        .sort((a, b) => b.end - a.end)[0];
      if (hjemBesøk) {
        const steder = v.filter(
          x =>
            x.start >= hjemBesøk.end - 2 * MIN &&
            x.end <= +F + 2 * MIN &&
            !erHjem(x) &&
            !erJobb(x) &&
            x.end - x.start >= GAP_MIN * MIN
        );
        if (steder.length) før = { hjemUt: hjemBesøk.end, steder };
      }
    }
    dager.push({ nøkkel: k, dato, blokker, hull, før });
  }
  return dager;
}

// Bygger én dag ut fra svarene dine og manuelle endringer
// Stedsnavn for reise via andre steder og avbrudd: nøkkel «dag|før» og «dag|hull|n». Fylles av byggStedTekster.
let STEDTEKST = {};
function byggDag(rå, svar, man, innst) {
  const nøk = rå.nøkkel;
  man = man || {};
  const notat = [];
  const blokker = rå.blokker.map(b => ({ s: b.s, e: b.e }));
  if (rå.før && svar[nøk + "|før"] === true) {
    blokker[0].s = rå.før.hjemUt;
    notat.push(`Regnet fra hjemmefra ${hm(rå.før.hjemUt)} via ${STEDTEKST[nøk + "|før"] || "annet sted"}`);
  }
  const sisteBlokk = blokker[blokker.length - 1];
  if (rå.manuellDag) notat.push("Dagen er registrert manuelt");
  else {
    if (man.start) notat.push(`Start manuell ${hm(man.start)} (tidslinje ${hm(rå.blokker[0].s)})`);
    if (man.slutt) notat.push(`Slutt manuell ${hmUt(man.slutt, rå.dato)} (tidslinje ${hmUt(rå.blokker[rå.blokker.length - 1].e, rå.dato)})`);
  }
  const segs = [{ s: blokker[0].s, e: blokker[0].e }];
  const utenfor = [];
  for (let i = 1; i < blokker.length; i++) {
    const tell = svar[nøk + "|hull|" + (i - 1)] === true;
    if (tell) {
      segs[segs.length - 1].e = blokker[i].e;
      notat.push(`Avbrudd ${hm(blokker[i - 1].e)}–${hm(blokker[i].s)} regnet med${STEDTEKST[nøk + "|hull|" + (i - 1)] ? " (ved " + STEDTEKST[nøk + "|hull|" + (i - 1)] + ")" : ""}`);
    } else {
      utenfor.push(blokker[i].s - blokker[i - 1].e);
      segs.push({ s: blokker[i].s, e: blokker[i].e });
      notat.push(`Borte ${hm(blokker[i - 1].e)}–${hm(blokker[i].s)}${STEDTEKST[nøk + "|hull|" + (i - 1)] ? " (ved " + STEDTEKST[nøk + "|hull|" + (i - 1)] + ")" : ""}`);
    }
  }
  const rader = segs.map(sg => {
    const inn = rund(sg.s, innst.avrund);
    const ut0 = rund(sg.e, innst.avrund);
    return { inn, ut: ut0 < inn ? inn : ut0, innEksakt: sg.s, utEksakt: sg.e };
  });
  if (man.start) rader[0].inn = medTid(rå.dato, man.start);
  if (man.slutt) rader[rader.length - 1].ut = medTid(rå.dato, man.slutt);
  const brutto = rader.reduce((s, r) => s + Math.max(0, r.ut - r.inn), 0);
  const harLunsjHull = utenfor.some(ms => ms >= FRAVÆR_SOM_LUNSJ_MIN * MIN);
  const lunsjMin =
    man.lunsj !== undefined && man.lunsj !== null
      ? man.lunsj
      : brutto > LUNSJ_GRENSE_MIN * MIN && !harLunsjHull
      ? innst.lunsjMin
      : 0;
  const timerMs = man.hopp ? 0 : Math.max(0, brutto - lunsjMin * MIN);
  return { nøkkel: nøk, dato: rå.dato, rader, lunsjMin, notat: notat.join("; "), timerMs, hopp: !!man.hopp };
}

function sumer(dager, innst) {
  const akt = dager.filter(d => !d.hopp);
  const timer = akt.reduce((s, d) => s + d.timerMs, 0);
  const lunsj = akt.reduce((s, d) => s + d.lunsjMin * MIN, 0);
  const grense = innst.timerMnd * 3600000;
  const sats = innst.sats || 0;
  const vanlig = (Math.min(timer, grense) / 3600000) * sats;
  const overtid = (Math.max(0, timer - grense) / 3600000) * sats * innst.overtidFaktor;
  return { timer, lunsj, vanlig, overtid, sum: vanlig + overtid, grense };
}

// Leser reiser (activity) og eventuelle stipunkter (timelinePath) fra Timeline-JSON
function lesRute(data) {
  const segs = Array.isArray(data) ? data : (data && data.semanticSegments) || [];
  const loc = x => parseLoc(typeof x === "string" ? x : x && (x.latLng || x.point));
  const akt = [];
  const sti = [];
  for (const s of segs) {
    if (!s) continue;
    const start = new Date(s.startTime);
    const end = new Date(s.endTime);
    if (s.activity && !isNaN(start) && !isNaN(end)) {
      const a = s.activity;
      const fra = loc(a.start);
      const til = loc(a.end);
      if (fra && til) {
        const tc = a.topCandidate || {};
        akt.push({ start, end, fra, til, type: String(tc.type || ""), meter: +a.distanceMeters || 0 });
      }
    }
    if (Array.isArray(s.timelinePath)) {
      const pts = [];
      for (const q of s.timelinePath) {
        const l = loc(q.point);
        let t = q.time ? new Date(q.time) : null;
        if (!t && q.durationMinutesOffsetFromStartTime !== undefined && !isNaN(start))
          t = new Date(+start + +q.durationMinutesOffsetFromStartTime * MIN);
        if (l && t && !isNaN(t)) pts.push({ t, loc: l });
      }
      if (pts.length) sti.push({ pts });
    }
  }
  return { akt, sti };
}

// Setter sammen ruta for én dag: stopp (hjem/jobb/annet) og strekningene mellom dem
function ruteFor(rå, besøk, rute, jobb, hjem) {
  const tFra = rå.før ? +rå.før.hjemUt - 15 * MIN : +rå.blokker[0].s - 60 * MIN;
  const tTil = +rå.blokker[rå.blokker.length - 1].e + 60 * MIN;
  const rolle = l =>
    dist(jobb, l) <= RADIUS_JOBB ? "jobb" : hjem && dist(hjem, l) <= RADIUS_HJEM ? "hjem" : "annet";
  const stopp = besøk
    .filter(v => v.end > tFra && v.start < tTil && v.end - v.start >= 5 * MIN)
    .sort((a, b) => a.start - b.start)
    .map(v => ({ start: v.start, end: v.end, loc: v.loc, rolle: rolle(v.loc) }));
  const alleSti = [];
  rute.sti.forEach(x => x.pts.forEach(q => alleSti.push(q)));
  const legs = [];
  for (let i = 0; i + 1 < stopp.length; i++) {
    const a = stopp[i];
    const b = stopp[i + 1];
    let pts = alleSti.filter(q => q.t >= +a.end - MIN && q.t <= +b.start + MIN).sort((x, y) => x.t - y.t).map(q => q.loc);
    let type = "sti";
    let modus = "";
    let meter = 0;
    const akt = rute.akt.filter(x => x.start >= +a.end - 3 * MIN && x.end <= +b.start + 3 * MIN).sort((x, y) => x.start - y.start);
    akt.forEach(x => {
      meter += x.meter;
      if (!modus) modus = x.type;
    });
    if (pts.length < 2) {
      if (akt.length) {
        type = "akt";
        pts = [akt[0].fra];
        akt.forEach(x => pts.push(x.til));
      } else {
        type = "ukjent";
        pts = [];
      }
    }
    pts = [a.loc].concat(pts, [b.loc]);
    legs.push({ fra: i, til: i + 1, pts, type, modus, meter, min: Math.round((b.start - a.end) / MIN) });
  }
  return { fraT: new Date(tFra), tilT: new Date(tTil), stopp, legs };
}
// ==== LOGIKK SLUTT


const esc = s =>
  String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");


// ==== GRAFISKE DIALOGER START
// Alle dialoger (new GAlert()) vises som grafiske kort inni den åpne siden (WebView) i stedet for Scriptables egne knapper.
// Uten åpen side (oppstartsmenyen, snarveier) brukes vanlig Scriptable-dialog.
const VV = [];
const PICKER = { aktiv: false, slutt: 0, gen: 0, ferdig: Promise.resolve(), slipp: null };
function pickerStart() {
  PICKER.aktiv = true;
  PICKER.gen++;
  PICKER.ferdig = new Promise(r => (PICKER.slipp = r));
}
function pickerSlutt() {
  PICKER.aktiv = false;
  PICKER.slutt = Date.now();
  if (PICKER.slipp) PICKER.slipp();
}
// Viser en side og holder styr på hvilken som er øverst. Hvis kamera/bibliotek lukker siden, åpnes den igjen.
async function presenterVV(wv) {
  const rec = { wv, kø: Promise.resolve() };
  rec.lukket = new Promise(r => (rec.slipp = r));
  VV.push(rec);
  try {
    for (;;) {
      await wv.present(true);
      if (!(PICKER.aktiv || Date.now() - PICKER.slutt < 2500) || rec.gen === PICKER.gen) break;
      rec.gen = PICKER.gen; // åpner bare én gang per kamera-/bibliotekbruk
      if (PICKER.aktiv) await PICKER.ferdig;
      await new Promise(r => (typeof Timer !== "undefined" ? Timer.schedule(300 + 400 * VV.indexOf(rec), false, r) : setTimeout(r, 300)));
    }
  } finally {
    const i = VV.indexOf(rec);
    if (i >= 0) VV.splice(i, 1);
    rec.slipp();
  }
}
let GRAFISK_DIALOG = false; // settes i main() ut fra innstillingen

const OV_CSS = `
#gov{position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,.5);display:flex;align-items:flex-end;justify-content:center;font:16px -apple-system,system-ui,sans-serif;-webkit-user-select:none;user-select:none;--gb:#fff;--gf:#000;--gk:#f2f2f7;--gs:#6c6c70;--ga:#0a84ff;--gr:#ff3b30}
@media (prefers-color-scheme:dark){#gov{--gb:#1c1c1e;--gf:#fff;--gk:#2c2c2e;--gs:#9a9aa0}}
#gov .gk{width:100%;max-width:560px;max-height:calc(100% - 100px);background:var(--gb);color:var(--gf);border-radius:20px 20px 0 0;padding:16px 14px calc(18px + env(safe-area-inset-bottom));display:flex;flex-direction:column;box-shadow:0 -6px 30px rgba(0,0,0,.35)}
#gov h2{margin:0 0 6px;font-size:19px;line-height:1.25;text-align:center}
#gov .gm{color:var(--gs);font-size:14.5px;line-height:1.4;white-space:pre-wrap;text-align:center;margin:0 0 10px;overflow:auto;max-height:34vh;-webkit-user-select:text;user-select:text}
#gov .gl{overflow:auto;-webkit-overflow-scrolling:touch;display:flex;flex-direction:column;gap:8px;padding:2px 0}
#gov .gt{display:block;width:100%;box-sizing:border-box;padding:15px 14px;border:0;border-radius:14px;background:var(--gk);color:var(--gf);font:inherit;font-size:17px;text-align:center;touch-action:manipulation}
#gov .gt:active{opacity:.55}
#gov .gt.p{background:var(--ga);color:#fff;font-weight:600}
#gov .gt.d{color:var(--gr)}
#gov .gc{margin-top:10px;background:transparent;color:var(--ga);font-size:16.5px;padding:10px}
#gov input{display:block;width:100%;box-sizing:border-box;font:inherit;font-size:17px;padding:12px;border:0;border-radius:12px;background:var(--gk);color:var(--gf);margin:0 0 8px;-webkit-user-select:text;user-select:text}
`;
// Kjøres inni siden. __CFG__ byttes ut med dialogens data. completion() gir svaret tilbake til Scriptable.
const OV_JS = `(function(){
var C=__CFG__;
var gamle=document.getElementById("gov");if(gamle)gamle.remove();
var st=document.getElementById("govst");
if(!st){st=document.createElement("style");st.id="govst";st.textContent=__CSS__;document.head.appendChild(st)}
var o=document.createElement("div");o.id="gov";
var k=document.createElement("div");k.className="gk";o.appendChild(k);
function el(t,c,x){var e=document.createElement(t);if(c)e.className=c;if(x!==undefined)e.textContent=x;return e}
if(C.t)k.appendChild(el("h2","",C.t));
if(C.m)k.appendChild(el("div","gm",C.m));
var ins=[];
C.f.forEach(function(f){var i=document.createElement("input");i.type=f.s?"password":"text";i.placeholder=f.ph||"";i.value=f.v||"";i.setAttribute("autocapitalize",f.s?"none":"sentences");i.setAttribute("autocorrect","off");k.appendChild(i);ins.push(i)});
var l=el("div","gl");k.appendChild(l);
var fer=false,prev=document.documentElement.style.overflow;
function ferdig(v){if(fer)return;fer=true;var f=ins.map(function(i){return i.value});o.remove();document.documentElement.style.overflow=prev;completion({v:v,f:f})}
var førsteNormal=true;
C.v.forEach(function(a,i){
  if(a.t==="Avbryt"&&C.c)return;
  var b=el("button","gt"+(a.k==="d"?" d":(førsteNormal&&C.f.length?" p":"")),a.t);
  if(a.k!=="d")førsteNormal=false;
  b.addEventListener("click",function(){ferdig(i)});l.appendChild(b)});
if(C.c){var c=el("button","gt gc",C.c);c.addEventListener("click",function(){ferdig(-1)});k.appendChild(c)}
document.documentElement.style.overflow="hidden";
document.body.appendChild(o);
})()`;

async function visOverlay(rec, a) {
  const cfg = { t: a.title || "", m: a.message || "", v: a.valg, c: a.cancel, f: a.felt };
  const js = OV_JS.replace("__CFG__", () => JSON.stringify(cfg)).replace("__CSS__", () => JSON.stringify(OV_CSS));
  const kjør = async () => {
    const r = await Promise.race([rec.wv.evaluateJavaScript(js, true), rec.lukket.then(() => ({ v: -1, f: [] }))]);
    return r || { v: -1, f: [] };
  };
  const løfte = rec.kø.then(kjør, kjør);
  rec.kø = løfte.catch(() => {});
  const r = await løfte;
  a.verdier = r.f || [];
  return typeof r.v === "number" ? r.v : -1;
}

class GAlert {
  constructor() {
    this.title = "";
    this.message = "";
    this.valg = [];
    this.felt = [];
    this.cancel = null;
    this.verdier = null;
    this.nativ = null;
  }
  addAction(t) {
    this.valg.push({ t: String(t), k: "n" });
  }
  addDestructiveAction(t) {
    this.valg.push({ t: String(t), k: "d" });
  }
  addCancelAction(t) {
    this.cancel = String(t);
  }
  addTextField(ph, v) {
    this.felt.push({ ph: ph || "", v: v === undefined || v === null ? "" : String(v), s: false });
  }
  addSecureTextField(ph, v) {
    this.felt.push({ ph: ph || "", v: v === undefined || v === null ? "" : String(v), s: true });
  }
  textFieldValue(i) {
    if (this.verdier) return this.verdier[i] === undefined ? "" : this.verdier[i];
    if (this.nativ) return this.nativ.textFieldValue(i);
    return this.felt[i] ? this.felt[i].v : "";
  }
  async present() {
    return this.vis(false);
  }
  async presentSheet() {
    return this.vis(true);
  }
  async vis(ark) {
    const rec = VV[VV.length - 1];
    if (rec && GRAFISK_DIALOG && !SNARVEI && typeof rec.wv.evaluateJavaScript === "function") {
      try {
        return await visOverlay(rec, this);
      } catch (e) {
        dbg("grafisk dialog feilet, bruker vanlig: " + (e && e.message ? e.message : e));
      }
    }
    const a = new Alert();
    a.title = this.title;
    a.message = this.message;
    this.valg.forEach(x => (x.k === "d" ? a.addDestructiveAction(x.t) : a.addAction(x.t)));
    if (this.cancel !== null) a.addCancelAction(this.cancel);
    this.felt.forEach(f => (f.s ? a.addSecureTextField(f.ph, f.v) : a.addTextField(f.ph, f.v)));
    this.nativ = a;
    return ark ? await a.presentSheet() : await a.present();
  }
}
// ==== GRAFISKE DIALOGER SLUTT

// ==== BILDER FRA KAMERA/BIBLIOTEK INNI SIDEN START
// Kamera og bibliotek åpnes av selve siden (fil-valg), så siden lukkes ikke og du kan ta flere bilder på rad.
const BILDE_HTML = `<input type="file" id="fkam" accept="image/*" capture="environment" style="display:none"><input type="file" id="fbib" accept="image/*" multiple style="display:none">`;
const BILDE_JS = `
window.__nye=[];var __bt=0;
function lesBilde(fil,cb){var u=URL.createObjectURL(fil),im=new Image();
  im.onload=function(){function sk(m,q){var s=Math.min(1,m/Math.max(im.naturalWidth,im.naturalHeight)),c=document.createElement("canvas");c.width=Math.max(1,Math.round(im.naturalWidth*s));c.height=Math.max(1,Math.round(im.naturalHeight*s));c.getContext("2d").drawImage(im,0,0,c.width,c.height);return c.toDataURL("image/jpeg",q).split(",")[1]}
    var id="b"+Date.now().toString(36)+(__bt++).toString(36)+Math.floor(Math.random()*1296).toString(36);
    var o={id:id,full:sk(1000,0.8),tum:sk(360,0.7)};URL.revokeObjectURL(u);cb(o)};
  im.onerror=function(){URL.revokeObjectURL(u);cb(null)};im.src=u}
function velgBilder(kilde,cb){var inp=document.getElementById(kilde==="kamera"?"fkam":"fbib");inp.value="";
  inp.onchange=function(){var fs=[].slice.call(inp.files||[]),ut=[],n=0;if(!fs.length)return;
    fs.forEach(function(f){lesBilde(f,function(o){if(o){window.__nye.push(o);ut.push({id:o.id,tum:o.tum})}if(++n===fs.length&&ut.length)cb(ut)})})};
  inp.click()}
`;
// Henter bildene siden har lest, skriver filene og gir id-ene
async function hentNyeBilder(wv) {
  let l = [];
  try {
    const t = await wv.evaluateJavaScript("(function(){var r=JSON.stringify(window.__nye||[]);window.__nye=[];return r})()");
    l = JSON.parse(t || "[]");
  } catch (e) {
    dbg("hentNyeBilder feilet: " + (e && e.message ? e.message : e));
  }
  if (l.length && !fm.fileExists(NOTATDIR())) fm.createDirectory(NOTATDIR(), true);
  l.forEach(o => {
    fm.write(bildeSti(o.id, false), Data.fromBase64String(o.full));
    fm.write(bildeSti(o.id, true), Data.fromBase64String(o.tum));
  });
  return l.map(o => o.id);
}
// ==== BILDER FRA KAMERA/BIBLIOTEK INNI SIDEN SLUTT

// ---------- Regneark (.xlsx uten ekstern bibliotek) ----------
const enc = s => {
  const b = unescape(encodeURIComponent(s));
  const u = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
  return u;
};
const crcTab = (() => {
  const t = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
const crc32 = u => {
  let c = 0xffffffff;
  for (let i = 0; i < u.length; i++) c = crcTab[(c ^ u[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const u16 = n => [n & 255, (n >>> 8) & 255];
const u32 = n => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];

function zip(filer) {
  const deler = [];
  const sentral = [];
  let offset = 0;
  for (const f of filer) {
    const navn = enc(f.navn);
    const data = enc(f.tekst);
    const crc = crc32(data);
    const lokal = Uint8Array.from([
      0x50, 0x4b, 3, 4, ...u16(20), ...u16(0), ...u16(0), ...u16(0), ...u16(0x21),
      ...u32(crc), ...u32(data.length), ...u32(data.length), ...u16(navn.length), ...u16(0),
    ]);
    deler.push(lokal, navn, data);
    sentral.push(
      Uint8Array.from([
        0x50, 0x4b, 1, 2, ...u16(20), ...u16(20), ...u16(0), ...u16(0), ...u16(0), ...u16(0x21),
        ...u32(crc), ...u32(data.length), ...u32(data.length), ...u16(navn.length),
        ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(offset),
      ]),
      navn
    );
    offset += lokal.length + navn.length + data.length;
  }
  const sentralLen = sentral.reduce((s, x) => s + x.length, 0);
  const slutt = Uint8Array.from([
    0x50, 0x4b, 5, 6, ...u16(0), ...u16(0), ...u16(filer.length), ...u16(filer.length),
    ...u32(sentralLen), ...u32(offset), ...u16(0),
  ]);
  const alle = [...deler, ...sentral, slutt];
  const ut = new Uint8Array(alle.reduce((s, x) => s + x.length, 0));
  let pos = 0;
  for (const x of alle) {
    ut.set(x, pos);
    pos += x.length;
  }
  return ut;
}

const base64 = u => {
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let s = "";
  for (let i = 0; i < u.length; i += 3) {
    const n = (u[i] << 16) | ((u[i + 1] || 0) << 8) | (u[i + 2] || 0);
    s += A[n >> 18] + A[(n >> 12) & 63] + (i + 1 < u.length ? A[(n >> 6) & 63] : "=") + (i + 2 < u.length ? A[n & 63] : "=");
  }
  return s;
};

const STIL_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="6"><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd\\ hh:mm"/><numFmt numFmtId="165" formatCode="yyyy\\-mm\\-dd"/><numFmt numFmtId="166" formatCode="dd\\.mm\\.yy"/><numFmt numFmtId="167" formatCode="hh:mm"/><numFmt numFmtId="168" formatCode="[h]:mm"/><numFmt numFmtId="169" formatCode="#,##0.00\\ &quot;kr&quot;"/></numFmts><fonts count="4"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font><font><b/><sz val="22"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF00A2FF"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left style="thin"><color rgb="FFBFBFBF"/></left><right style="thin"><color rgb="FFBFBFBF"/></right><top style="thin"><color rgb="FFBFBFBF"/></top><bottom style="thin"><color rgb="FFBFBFBF"/></bottom><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="13"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="2" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="0" fontId="2" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center"/></xf><xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1"/><xf numFmtId="166" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1"/><xf numFmtId="167" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1"/><xf numFmtId="168" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1"/><xf numFmtId="169" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1"/><xf numFmtId="9" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1"/><xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;

// Stil-indekser: 1 fet, 2 dato+tid, 3 0,00, 4 dato, 5 overskrift, 6 tekst, 7 dd.mm.åå, 8 tt:mm, 9 [t]:mm, 10 kr, 11 %, 12 tittel
function ark(rader, bredder) {
  const celle = (v, r, c) => {
    if (v === null || v === undefined) return "";
    const ref = String.fromCharCode(65 + c) + (r + 1);
    const o = typeof v === "object" ? v : { v };
    const st = o.s ? ` s="${o.s}"` : "";
    if (o.f !== undefined) {
      if (o.t === "str") return `<c r="${ref}" t="str"${st}><f>${esc(o.f)}</f><v>${esc(o.v)}</v></c>`;
      return `<c r="${ref}"${st}><f>${esc(o.f)}</f><v>${o.v}</v></c>`;
    }
    if (o.v === undefined || o.v === null) return `<c r="${ref}"${st}/>`;
    if (typeof o.v === "number") return `<c r="${ref}"${st}><v>${o.v}</v></c>`;
    return `<c r="${ref}" t="inlineStr"${st}><is><t>${esc(o.v)}</t></is></c>`;
  };
  const cols = bredder.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join("");
  const rows = rader.map((rad, r) => `<row r="${r + 1}">${rad.map((v, c) => celle(v, r, c)).join("")}</row>`).join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cols>${cols}</cols><sheetData>${rows}</sheetData></worksheet>`;
}


// ==== EKSPORT START
// Ren xlsx uten bibliotek: ZIP + XML. Formler lagres med ferdig utregnede verdier.
const serial = d => (d.getTime() - d.getTimezoneOffset() * 60000) / 86400000 + 25569;
const brøk = (t, dato) => (t.getHours() * 60 + t.getMinutes()) / 1440 + (dagStart(t) > dagStart(dato) ? 1 : 0);

function byggTimelisteXlsx(dager, c) {
  const akt = dager.filter(d => !d.hopp);
  const perDato = {};
  akt.forEach(d => (perDato[d.nøkkel] = d));
  const datoer = [];
  for (let d = dagStart(c.fra); d < c.til && datoer.length < 400; d = nesteDag(d)) datoer.push(d);

  const R0 = 11; // første datarad
  const T = v => ({ v, s: 6 });
  const TT = v => (v ? T(v) : { s: 6 });
  const Hd = v => ({ v, s: 5 });
  const timerF = r => `IF(OR(D${r}="",C${r}=""),"",D${r}-C${r})`;

  let sumE = 0;
  let sumF = 0;
  const dataRader = [];
  for (const dato of datoer) {
    const dg = perDato[dagNøkkel(dato)];
    const serDato = Math.floor(serial(dato) + 1e-6);
    if (!dg) {
      const r = R0 + dataRader.length;
      dataRader.push([{ s: 6 }, { v: serDato, s: 7 }, { s: 8 }, { s: 8 }, { f: timerF(r), v: "", t: "str", s: 9 }, { s: 9 }, { s: 6 }, { s: 6 }, { s: 6 }]);
      continue;
    }
    dg.rader.forEach((rad, j) => {
      const r = R0 + dataRader.length;
      const inn = brøk(rad.inn, dato);
      const ut = brøk(rad.ut, dato);
      sumE += ut - inn;
      let lunsjCelle = { s: 9 };
      if (j === 0 && dg.lunsjMin > 0) {
        lunsjCelle = { v: dg.lunsjMin / 1440, s: 9 };
        sumF += dg.lunsjMin / 1440;
      }
      dataRader.push([
        T(c.ansatt),
        { v: serDato, s: 7 },
        { v: inn, s: 8 },
        { v: ut, s: 8 },
        { f: timerF(r), v: ut - inn, s: 9 },
        lunsjCelle,
        j === 0 ? TT([dg.notat, dg.egetNotat].filter(Boolean).join("; ")) : { s: 6 },
        T(hm(rad.innEksakt)),
        T(hm(rad.utEksakt)),
      ]);
    });
  }
  const RN = R0 + dataRader.length - 1;
  const TIMER_MND = c.timerMnd / 24;
  const netto = sumE - sumF;
  const vanlig = Math.min(netto, TIMER_MND) * 24 * c.sats;
  const overtid = (Math.max(netto, TIMER_MND) - TIMER_MND) * 24 * c.sats * c.overtidFaktor;

  const rader = [
    [{ v: `Timeliste – ${c.sted}`, s: 12 }],
    [],
    [Hd("Lunsj"), Hd("Timer i mnd"), Hd("Overtid"), null, null, Hd("Sum arbeidede timer")],
    [{ v: c.lunsjMin / 1440, s: 9 }, { v: TIMER_MND, s: 9 }, { v: c.overtidFaktor, s: 11 }, null, null, { f: "D7", v: netto, s: 9 }],
    [],
    [Hd("Ansatte"), Hd("Stilling"), Hd("Timesats"), Hd("Sum timer"), Hd("Vanlig lønn"), Hd("Overtid"), Hd("Sum")],
    [
      T(c.ansatt),
      T(c.stilling || ""),
      { v: c.sats, s: 10 },
      { f: `SUM($E$${R0}:$E$${RN})-D8`, v: netto, s: 9 },
      { f: "MIN(D7,$B$4)*24*C7", v: vanlig, s: 10 },
      { f: "(MAX(D7,$B$4)-$B$4)*24*C7*$C$4", v: overtid, s: 10 },
      { f: "E7+F7", v: vanlig + overtid, s: 10 },
    ],
    [T("Lunsj"), { s: 6 }, { s: 6 }, { f: `SUM($F$${R0}:$F$${RN})`, v: sumF, s: 9 }, { s: 6 }, { s: 6 }, { s: 6 }],
    [],
    [Hd("Ansatte"), Hd("Dato"), Hd("Inn"), Hd("Ut"), Hd("Timer"), Hd("Lunsj"), Hd("Notat"), Hd("Faktisk inn"), Hd("Faktisk ut")],
    ...dataRader,
  ];

  // Ark 2: timer per prosjekt (sammendrag med SUMIF + detaljer)
  const PL = c.prosjektLinjer || [];
  let ark2 = null;
  if (PL.length) {
    const navn = [...new Set(PL.map(x => x.p))];
    const P = navn.length;
    const d0 = 7 + P;
    const dN = d0 + PL.length - 1;
    const rader2 = [[{ v: `Prosjekter – ${c.sted}`, s: 12 }], [], [Hd("Prosjekt"), Hd("Sum timer")]];
    navn.forEach((n, i) => {
      const sum = PL.filter(x => x.p === n).reduce((t, x) => t + x.min, 0) / 1440;
      rader2.push([T(n), { f: `SUMIF($B$${d0}:$B$${dN},A${4 + i},$E$${d0}:$E$${dN})`, v: sum, s: 9 }]);
    });
    rader2.push([T("Sum"), { f: `SUM(B4:B${3 + P})`, v: PL.reduce((t, x) => t + x.min, 0) / 1440, s: 9 }]);
    rader2.push([]);
    rader2.push([Hd("Dato"), Hd("Prosjekt"), Hd("Underkategori"), Hd("Beskrivelse"), Hd("Timer")]);
    PL.forEach(x => rader2.push([{ v: Math.floor(serial(x.dato) + 1e-6), s: 7 }, T(x.p), TT(x.u || ""), TT(x.b), { v: x.min / 1440, s: 9 }]));
    ark2 = ark(rader2, [16, 24, 24, 44, 12]);
  }
  const NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
  const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const X = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const filer = [
    {
      navn: "[Content_Types].xml",
      tekst: `${X}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>${ark2 ? '<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' : ""}<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`,
    },
    {
      navn: "_rels/.rels",
      tekst: `${X}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    },
    {
      navn: "xl/workbook.xml",
      tekst: `${X}<workbook xmlns="${NS}" xmlns:r="${REL}"><sheets><sheet name="Timeliste" sheetId="1" r:id="rId1"/>${ark2 ? '<sheet name="Prosjekter" sheetId="2" r:id="rId3"/>' : ""}</sheets><calcPr fullCalcOnLoad="1"/></workbook>`,
    },
    {
      navn: "xl/_rels/workbook.xml.rels",
      tekst: `${X}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${REL}/styles" Target="styles.xml"/>${ark2 ? `<Relationship Id="rId3" Type="${REL}/worksheet" Target="worksheets/sheet2.xml"/>` : ""}</Relationships>`,
    },
    { navn: "xl/styles.xml", tekst: STIL_XML },
    ...(ark2 ? [{ navn: "xl/worksheets/sheet2.xml", tekst: ark2 }] : []),
    { navn: "xl/worksheets/sheet1.xml", tekst: ark(rader, [20, 14, 12, 14, 16, 14, 42, 12, 12]) },
  ];
  return base64(zip(filer));
}


// base64 -> binærstreng (ett tegn per byte), og enkel JPEG-header-lesing
function b64Bin(b64) {
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const rev = {};
  for (let i = 0; i < 64; i++) rev[A[i]] = i;
  const rent = String(b64).replace(/[^A-Za-z0-9+/]/g, "");
  const arr = new Uint8Array(Math.floor((rent.length * 3) / 4));
  let buf = 0;
  let bits = 0;
  let n = 0;
  for (let i = 0; i < rent.length; i++) {
    buf = (buf << 6) | rev[rent[i]];
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      arr[n++] = (buf >> bits) & 255;
      buf &= (1 << bits) - 1;
    }
  }
  const deler = [];
  for (let i = 0; i < n; i += 8192) deler.push(String.fromCharCode.apply(null, Array.from(arr.subarray(i, Math.min(n, i + 8192)))));
  return deler.join("");
}
function jpegInfo(bin) {
  const c = i => bin.charCodeAt(i);
  let i = 2;
  while (i + 9 < bin.length) {
    if (c(i) !== 255) {
      i++;
      continue;
    }
    const m = c(i + 1);
    if (m === 255) {
      i++;
      continue;
    }
    if (m === 1 || (m >= 208 && m <= 217)) {
      i += 2;
      continue;
    }
    if (m >= 192 && m <= 207 && m !== 196 && m !== 200 && m !== 204)
      return { h: (c(i + 5) << 8) | c(i + 6), w: (c(i + 7) << 8) | c(i + 8), komp: c(i + 9) };
    i += 2 + ((c(i + 2) << 8) | c(i + 3));
  }
  return null;
}

// ---------- PDF (skrevet for hånd, standard Helvetica, ingen biblioteker) ----------
function byggPdf(dager, c, modus) {
  const RAP = modus === "rapport" || modus === "rapportAg"; // dagsrapport: én seksjon per dag med kommentarer og bilder
  const PROS = modus === "prosjekt"; // detaljert prosjektrapport (prosjekt, underkategorier, datoer)
  const AG = modus === "arbeidsgiver"; // til arbeidsgiver: dato, inn, ut, lunsj og timer – uten lønn
  const akt = dager.filter(d => !d.hopp).sort((a, b) => a.dato - b.dato);
  const S = PROS ? { timer: 0 } : sumer(dager, c);
  const W = 595, H = 842, ML = 40, MR = 40;
  const sider = [];
  const bildeObj = [];
  let ops = null;
  let y = 0;
  const win = s =>
    String(s)
      .replace(/[^\x20-\x7e\xa0-\xff]/g, ch => ({ "–": "\x96", "—": "\x97", "…": "\x85", "›": "\x9b", "→": "-" }[ch] || "?"))
      .replace(/([\\()])/g, "\\$1");
  const tekst = (x, yy, s, size, fet, farge) =>
    ops.push(`BT ${farge || "0 g"} /${fet ? "F2" : "F1"} ${size} Tf ${x.toFixed(1)} ${(H - yy).toFixed(1)} Td (${win(s)}) Tj ET`);
  const boks = (x, yy, w, h, rgb) => ops.push(`${rgb} rg ${x.toFixed(1)} ${(H - yy - h).toFixed(1)} ${w.toFixed(1)} ${h} re f`);
  const ramme = (x, yy, w, h) => ops.push(`0.75 G 0.5 w ${x.toFixed(1)} ${(H - yy - h).toFixed(1)} ${w.toFixed(1)} ${h} re S`);
  const nySide = () => {
    ops = [];
    ops.bilder = [];
    sider.push(ops);
    y = 50;
  };

  nySide();
  tekst(ML, y + 14, `${c.tittel || (RAP ? "Dagsrapport" : "Timeliste")} – ${c.sted}`, 20, true);
  y += 32;
  if (c.ansatt) {
    tekst(ML, y, `${c.ansatt}${c.stilling ? " · " + c.stilling : ""}`, 11);
    y += 15;
  }
  tekst(ML, y, `Periode: ${dmy(c.fra)} – ${dmy(new Date(c.til.getTime() - 1))}`, 10, false, "0.4 g");
  y += 24;

  if (AG || RAP || PROS) {
    const bw = 150;
    boks(ML, y, bw, 18, "0 0.635 1");
    tekst(ML + 6, y + 12.5, c.sumLabel || "Sum timer", 9, true, "1 g");
    y += 18;
    ramme(ML, y, bw, 20);
    tekst(ML + 6, y + 14, c.sumTekst || tidMs(S.timer), 11, true);
    y += 20 + 20;
  } else {
    const cw = (W - ML - MR) / 5;
    const hode = ["Sum timer", "Timesats", "Vanlig lønn", "Overtid", "Sum"];
    const verd = [tidMs(S.timer), kr(c.sats), kr(S.vanlig), kr(S.overtid), kr(S.sum)];
    hode.forEach((h, i) => {
      boks(ML + i * cw, y, cw, 18, "0 0.635 1");
      tekst(ML + i * cw + 6, y + 12.5, h, 9, true, "1 g");
    });
    y += 18;
    verd.forEach((v, i) => {
      ramme(ML + i * cw, y, cw, 20);
      tekst(ML + i * cw + 6, y + 14, v, 10, i === 4);
    });
    y += 20;
    tekst(
      ML,
      y + 14,
      `Timer i måneden: ${varFmt(S.grense)} · Overtid: ${Math.round(c.overtidFaktor * 100)} % · Lunsj trukket fra: ${varFmt(S.lunsj)}`,
      8.5,
      false,
      "0.4 g"
    );
    y += 32;
  }

  if (!RAP && !PROS) {
  const kol = AG
    ? [["Dato", 0], ["Inn", 100], ["Ut", 160], ["Lunsj", 220], ["Timer", 280]]
    : [["Dato", 0], ["Inn", 84], ["Ut", 128], ["Lunsj", 172], ["Timer", 216], ["Faktisk tid", 262], ["Notat", 340]];
  const TB = AG ? 340 : W - ML - MR; // tabellbredde
  const tabellHode = () => {
    boks(ML, y, TB, 16, "0 0.635 1");
    kol.forEach(([n, x]) => tekst(ML + x + 4, y + 11.5, n, 9, true, "1 g"));
    y += 16;
  };
  tabellHode();
  const RH = 15;
  let strip = false;
  const rad = (celler, fet) => {
    if (y + RH > H - 60) {
      nySide();
      tabellHode();
      strip = false;
    }
    if (strip) boks(ML, y, TB, RH, "0.95 0.95 0.95");
    strip = !strip;
    celler.forEach((t, i) => t && tekst(ML + kol[i][1] + 4, y + 10.5, t, 8.5, fet));
    y += RH;
  };
  for (const d of akt) {
    d.rader.forEach((r, j) => {
      const netto = Math.max(0, r.ut - r.inn) - (j === 0 ? d.lunsjMin * MIN : 0);
      const dato = `${UKEDAG[d.dato.getDay()]} ${dmy(d.dato)}`;
      if (AG) {
        rad([dato, hm(r.inn), hmUt(r.ut, d.dato), j === 0 && d.lunsjMin ? varFmt(d.lunsjMin * MIN) : "", varFmt(netto)]);
        return;
      }
      const notat = j === 0 ? [d.notat, d.egetNotat].filter(Boolean).join("; ") : "";
      // Notatet brytes over flere linjer, så stedsnavn og adresser ikke kuttes
      const nl = [];
      let nå0 = "";
      notat.split(/\s+/).forEach(ord => {
        if (nå0 && (nå0 + " " + ord).length > 40) (nl.push(nå0), (nå0 = ord));
        else nå0 = (nå0 + " " + ord).trim();
      });
      if (nå0) nl.push(nå0);
      rad([
        dato,
        hm(r.inn),
        hmUt(r.ut, d.dato),
        j === 0 && d.lunsjMin ? varFmt(d.lunsjMin * MIN) : "",
        varFmt(netto),
        `${hm(r.innEksakt)}–${hmUt(r.utEksakt, d.dato)}`,
        nl[0] || "",
      ]);
      nl.slice(1).forEach(l2 => {
        strip = !strip;
        rad(["", "", "", "", "", "", l2]);
      });
    });
  }
  ops.push(`0.5 G 0.8 w ${ML} ${H - y - 1} m ${ML + TB} ${H - y - 1} l S`);
  if (AG) rad(["Sum", "", "", varFmt(S.lunsj), varFmt(S.timer)], true);
  else rad(["Sum", "", "", varFmt(S.lunsj), varFmt(S.timer), "", ""], true);

  }

  const bryt = (t, maks) => {
    const ut = [];
    String(t || "")
      .split(/\n/)
      .forEach(linje => {
        let nå = "";
        linje.split(/\s+/).forEach(ord => {
          while (ord.length > maks) {
            if (nå) ut.push(nå), (nå = "");
            ut.push(ord.slice(0, maks));
            ord = ord.slice(maks);
          }
          if ((nå + " " + ord).trim().length > maks) ut.push(nå), (nå = ord);
          else nå = (nå + " " + ord).trim();
        });
        ut.push(nå);
      });
    return ut;
  };
  // Kart over steder besøkt før eller under jobb (kun privat PDF)
  if (!AG && !RAP && !PROS && c.kart && c.kart.legend && c.kart.legend.length) {
    nySide();
    tekst(ML, y + 14, "Steder og reiserute", 16, true);
    y += 30;
    tekst(ML, y, "Steder du var innom før eller under arbeid. J = jobb, H = hjem, tall = andre steder.", 9, false, "0.4 g");
    y += 14;
    const kb = c.kart.bilde && c.kart.bilde.b64 ? c.kart.bilde : null;
    const bin = kb ? b64Bin(kb.b64) : null;
    const info = bin ? jpegInfo(bin) : null;
    if (info) {
      const bw = W - ML - MR;
      const bh = (bw * info.h) / info.w;
      const idx = bildeObj.length;
      bildeObj.push({ bin, info, w: bw, h: bh });
      ops.push(`q ${bw.toFixed(1)} 0 0 ${bh.toFixed(1)} ${ML} ${(H - y - bh).toFixed(1)} cm /Im${idx} Do Q`);
      ops.bilder.push(idx);
      ramme(ML, y, bw, bh);
      y += bh + 14;
    } else {
      tekst(ML, y + 10, "Kartet kunne ikke tegnes (ingen nett?). Stedene er listet under.", 9, false, "0.5 g");
      y += 22;
    }
    for (const l of c.kart.legend) {
      const rader = bryt(`${l.nr}. ${l.navn} - ${l.antall} ${l.antall === 1 ? "besøk" : "besøk"}: ${l.datoer.join(", ")}`, 105);
      if (y + rader.length * 12 + 4 > H - 50) nySide();
      rader.forEach((t, i) => {
        tekst(ML + (i ? 14 : 0), y + 9, t, 9.5, i === 0);
        y += 12;
      });
      y += 3;
    }
  }

  // Prosjektrapport: per prosjekt total, underkategorier og detaljer med datoer
  if (PROS) {
    const BW = W - ML - MR;
    const ny = (h, p) => {
      if (y + h > H - 50) {
        nySide();
        if (p) {
          tekst(ML, y + 9, `${p.navn} (forts.)`, 9, true, "0.4 g");
          y += 16;
        }
      }
    };
    for (const pr of c.prosjektDetalj || []) {
      ny(80);
      boks(ML, y, BW, 22, "0 0.635 1");
      tekst(ML + 8, y + 15, pr.navn, 12, true, "1 g");
      const tot = `${tidTekst(pr.min)} totalt`;
      tekst(ML + BW - 8 - tot.length * 5.6, y + 15, tot, 11, true, "1 g");
      y += 22;
      if (pr.ref) {
        tekst(ML + 2, y + 12, pr.ref, 8.5, false, "0.4 g");
        y += 14;
      }
      tekst(ML + 2, y + 18, `${pr.dager} dag${pr.dager === 1 ? "" : "er"} med registrert tid`, 8.5, false, "0.4 g");
      y += 26;
      tekst(ML + 2, y + 9, "Underkategorier", 9.5, true);
      y += 16;
      for (const u of pr.under) {
        ny(14, pr);
        tekst(ML + 12, y + 9, u.navn, 9.5);
        tekst(ML + 250, y + 9, tidTekst(u.min), 9.5, true);
        tekst(ML + 320, y + 9, `${u.dager} dag${u.dager === 1 ? "" : "er"}`, 8.5, false, "0.5 g");
        const maksU = Math.max(...pr.under.map(q => q.min), 1);
        boks(ML + 380, y + 3, Math.max(2, (u.min / maksU) * (BW - 384)), 6, "0.66 0.77 0.9");
        y += 13;
      }
      y += 10;
      ny(40, pr);
      tekst(ML + 2, y + 9, "Dag for dag", 9.5, true);
      y += 18;
      for (const dg of pr.dagDetalj || []) {
        ny(60, pr);
        boks(ML, y, BW, 16, "0.93 0.95 0.97");
        tekst(ML + 6, y + 11.5, `${UKEDAG[dg.dato.getDay()]} ${dmy(dg.dato)}`, 10, true);
        const dt = tidTekst(dg.min);
        tekst(ML + BW - 6 - dt.length * 5.4, y + 11.5, dt, 10, true);
        y += 21;
        for (const l of dg.linjer.flatMap(x => bryt("- " + x, 100))) {
          ny(13, pr);
          tekst(ML + 6, y + 9, l, 9.5);
          y += 12;
        }
        for (const l of dg.tekst ? bryt(dg.tekst, 100) : []) {
          ny(13, pr);
          tekst(ML + 6, y + 9, l, 9, false, "0.3 g");
          y += 11.5;
        }
        const bs = [];
        for (const it of dg.bilder || []) {
          const b64 = typeof it === "string" ? it : it.b;
          const bin = b64Bin(b64);
          const info = jpegInfo(bin);
          if (!info) continue;
          const f = Math.min(200 / info.w, 150 / info.h, 1.5);
          bs.push({ bin, info, w: info.w * f, h: info.h * f, kl: typeof it === "string" || !it.k ? [] : bryt(it.k, 42).slice(0, 6) });
        }
        if (bs.length) y += 4;
        for (let k = 0; k < bs.length; k += 2) {
          const rad2 = bs.slice(k, k + 2);
          const radH = Math.max(...rad2.map(b => b.h + b.kl.length * 10));
          ny(radH + 6, pr);
          rad2.forEach((b, j2) => {
            const idx = bildeObj.length;
            bildeObj.push(b);
            const x = ML + 6 + j2 * 215;
            ops.push(`q ${b.w.toFixed(1)} 0 0 ${b.h.toFixed(1)} ${x.toFixed(1)} ${(H - y - b.h).toFixed(1)} cm /Im${idx} Do Q`);
            ops.bilder.push(idx);
            b.kl.forEach((l, li) => tekst(x, y + b.h + 9 + li * 10, l, 8.5, false, "0.3 g"));
          });
          y += radH + 6;
        }
        y += 10;
      }
      y += 22;
    }
  }

  // Vedlegg: egne notater og bilder (kun i den private PDF-en)
  if ((RAP || !AG) && c.vedlegg && c.vedlegg.length) {
    if (!RAP) {
      nySide();
      tekst(ML, y + 14, "Logg, notater og bilder", 16, true);
      y += 36;
    }
    if (RAP) y += 6;
    if (c.prosjektSum && c.prosjektSum.length) {
      if (y + 30 > H - 50) nySide();
      tekst(ML, y + 10, "Timer per prosjekt", 11, true);
      y += 18;
      for (const x of c.prosjektSum) {
        if (y + 14 > H - 50) nySide();
        tekst(ML, y + 9, x.navn, 9.5);
        tekst(ML + 260, y + 9, tidTekst(x.min), 9.5, true);
        y += 13;
      }
      y += 12;
    }
    for (const v of c.vedlegg) {
      if (y + 40 > H - 50) nySide();
      tekst(ML, y + 12, `${UKEDAG[v.dato.getDay()]} ${dmy(v.dato)}`, 11, true);
      y += 16;
      if (v.info) {
        tekst(ML, y + 8, v.info, 9, false, "0.4 g");
        y += 14;
      }
      y += 4;
      for (const l of (v.linjer || []).flatMap(x => bryt("- " + x, 100))) {
        if (y + 12 > H - 50) nySide();
        tekst(ML, y + 9, l, 9.5, true);
        y += 12;
      }
      for (const l of v.tekst ? bryt(v.tekst, 100) : []) {
        if (y + 12 > H - 50) nySide();
        tekst(ML, y + 9, l, 9.5);
        y += 12;
      }
      y += 6;
      const bs = [];
      for (const it of v.bilder || []) {
        const b64 = typeof it === "string" ? it : it.b;
        const bin = b64Bin(b64);
        const info = jpegInfo(bin);
        if (!info) continue;
        const f = Math.min(250 / info.w, 300 / info.h, 1.5);
        bs.push({ bin, info, w: info.w * f, h: info.h * f, kl: typeof it === "string" || !it.k ? [] : bryt(it.k, 50).slice(0, 6) });
      }
      for (let k = 0; k < bs.length; k += 2) {
        const rad2 = bs.slice(k, k + 2);
        const radH = Math.max(...rad2.map(b => b.h + b.kl.length * 10));
        if (y + radH > H - 50) nySide();
        rad2.forEach((b, j) => {
          const idx = bildeObj.length;
          bildeObj.push(b);
          const x = ML + j * 265;
          ops.push(`q ${b.w.toFixed(1)} 0 0 ${b.h.toFixed(1)} ${x.toFixed(1)} ${(H - y - b.h).toFixed(1)} cm /Im${idx} Do Q`);
          ops.bilder.push(idx);
          b.kl.forEach((l, li) => tekst(x, y + b.h + 9 + li * 10, l, 8.5, false, "0.3 g"));
        });
        y += radH + 10;
      }
      y += 8;
    }
  }

  // Endringslogg: bare i den private PDF-en, når en låst periode er endret og sendt på nytt
  if (!AG && !RAP && !PROS && c.endringsLogg && c.endringsLogg.length) {
    nySide();
    tekst(ML, y + 14, "Endringslogg", 16, true);
    y += 36;
    tekst(ML, y, "Endringer etter at perioden først ble sendt inn.", 9, false, "0.4 g");
    y += 18;
    for (const e of c.endringsLogg) {
      if (y + 40 > H - 50) nySide();
      const d0 = new Date(e.tid);
      tekst(ML, y + 12, `Versjon ${e.versjon} - sendt ${dmy(d0)} ${hm(d0)}`, 11, true);
      y += 16;
      if (e.åpnet) {
        tekst(ML, y + 8, `Låst opp ${dmy(new Date(e.åpnet))} ${hm(new Date(e.åpnet))}`, 9, false, "0.4 g");
        y += 13;
      }
      const rader = !e.sammenlignet ? ["Ingen sammenligning tilgjengelig (forrige versjon manglet detaljer)."] : e.endringer.length ? e.endringer : ["Ingen endringer i tider, timer, linjer eller notater."];
      for (const l of rader.flatMap(x => bryt("- " + x, 100))) {
        if (y + 12 > H - 50) nySide();
        tekst(ML, y + 9, l, 9.5);
        y += 12;
      }
      y += 12;
    }
  }

  const antall = sider.length;
  sider.forEach((o, i) => {
    ops = o;
    tekst(ML, H - 26, `Opprettet ${dmy(new Date())} ${hm(new Date())}`, 8, false, "0.5 g");
    tekst(W - MR - 40, H - 26, `Side ${i + 1}/${antall}`, 8, false, "0.5 g");
  });

  const NB = bildeObj.length;
  const sideId = i => 5 + NB + i * 2;
  const objs = [];
  objs[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objs[2] = `<< /Type /Pages /Kids [${sider.map((_, i) => `${sideId(i)} 0 R`).join(" ")}] /Count ${antall} >>`;
  objs[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";
  objs[4] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>";
  bildeObj.forEach((b, i) => {
    const cs = b.info.komp === 1 ? "/DeviceGray" : "/DeviceRGB";
    objs[5 + i] = `<< /Type /XObject /Subtype /Image /Width ${b.info.w} /Height ${b.info.h} /ColorSpace ${cs} /BitsPerComponent 8 /Filter /DCTDecode /Length ${b.bin.length} >>\nstream\n${b.bin}\nendstream`;
  });
  sider.forEach((o, i) => {
    const innhold = o.join("\n");
    const id = sideId(i);
    const xo = o.bilder && o.bilder.length ? ` /XObject << ${o.bilder.map(n => `/Im${n} ${5 + n} 0 R`).join(" ")} >>` : "";
    objs[id] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >>${xo} >> /Contents ${id + 1} 0 R >>`;
    objs[id + 1] = `<< /Length ${innhold.length} >>\nstream\n${innhold}\nendstream`;
  });
  let ut = "%PDF-1.4\n";
  const off = [];
  for (let i = 1; i < objs.length; i++) {
    off[i] = ut.length;
    ut += `${i} 0 obj\n${objs[i]}\nendobj\n`;
  }
  const xref = ut.length;
  ut += `xref\n0 ${objs.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < objs.length; i++) ut += `${String(off[i]).padStart(10, "0")} 00000 n \n`;
  ut += `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  const u = new Uint8Array(ut.length);
  for (let i = 0; i < ut.length; i++) u[i] = ut.charCodeAt(i) & 255;
  return base64(u);
}
// ==== EKSPORT SLUTT



// ==== OVERSIKT (HTML) START
const MÅNED = ["jan", "feb", "mar", "apr", "mai", "jun", "jul", "aug", "sep", "okt", "nov", "des"];

const OVERSIKT_CSS = `:root{color-scheme:light dark;--bg:#f2f2f7;--kort:#fff;--fg:#111;--mut:#6b6b72;--acc:#0a84ff;--acc2:#e8f1ff;--varsel:#b26a00;--varselbg:#fff4e0;--grå:#eeeef2}
@media (prefers-color-scheme:dark){:root{--bg:#000;--kort:#1c1c1e;--fg:#f2f2f7;--mut:#9a9aa1;--acc:#4da3ff;--acc2:#12263d;--varsel:#ffb84d;--varselbg:#33260f;--grå:#2c2c2e}}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent;-webkit-user-select:none;user-select:none}
body{margin:0;background:var(--bg);color:var(--fg);font:16px -apple-system,system-ui,sans-serif;padding:104px 14px calc(40px + env(safe-area-inset-bottom))}
.topp{margin:0 4px 14px}
.sted{font-size:14px;color:var(--mut);letter-spacing:.02em;text-transform:uppercase}
.sum{font-size:46px;font-weight:700;letter-spacing:-.02em;line-height:1.1}
.sum small{font-size:20px;font-weight:600;color:var(--mut)}
.periode{color:var(--mut);margin-top:2px}
.nokkel{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin:14px 0}
.nokkel div{background:var(--kort);border-radius:14px;padding:10px 12px}
.nokkel b{display:block;font-size:19px}
.nokkel span{font-size:12px;color:var(--mut)}
.knapper{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:18px}
.knapp{border-radius:14px;padding:13px 10px;font-weight:600;font-size:15px;background:var(--acc2);color:var(--acc);text-align:center}
.knapp.h{background:var(--acc);color:#fff}
.knapp small{display:block;font-weight:400;font-size:11px;opacity:.85;margin-top:2px}
h2{font-size:13px;color:var(--mut);text-transform:uppercase;letter-spacing:.04em;margin:18px 6px 8px}
.dag{background:var(--kort);border-radius:16px;padding:12px 14px;margin-bottom:8px;display:grid;grid-template-columns:56px 1fr auto;gap:10px;align-items:center}
.dato{text-align:center;line-height:1.1}
.dato b{display:block;font-size:22px}
.dato span{font-size:12px;color:var(--mut);text-transform:uppercase}
.tid{font-size:18px;font-weight:600}
.faktisk{font-size:12.5px;color:var(--mut);margin-top:2px}
.timer{font-size:20px;font-weight:700;text-align:right}
.timer small{display:block;font-size:11.5px;font-weight:400;color:var(--mut)}
.merke{grid-column:2 / 4;font-size:12.5px;border-radius:8px;padding:5px 9px;background:var(--varselbg);color:var(--varsel)}
.merke.grå{background:var(--grå);color:var(--mut)}
.merke.adv{background:#fde8e6;color:#b3261e}
@media (prefers-color-scheme:dark){.merke.adv{background:#3a1816;color:#ff8a80}}
.merke.blå{background:var(--acc2);color:var(--fg)}
.tum{grid-column:2 / 4;display:flex;gap:6px;flex-wrap:wrap}
.tum img{height:64px;width:auto;border-radius:8px;display:block}
.pille{grid-column:2 / 4;justify-self:start;font-size:13px;font-weight:600;color:var(--acc);background:var(--acc2);border-radius:999px;padding:6px 12px}
.hopp{opacity:.55}
.aktiv{transform:scale(.98);opacity:.7}
.dataadv{color:#b3261e;font-weight:600}
.bunn{color:var(--mut);font-size:12px;text-align:center;margin-top:12px}
.merke.blå2{background:var(--acc2)}
.sum.liten{font-size:36px}
`;
const oversiktJs = y => `var y0 = ${Math.round(y || 0)};
if (y0 > 0) window.scrollTo(0, y0);
document.addEventListener('click', function (e) {
  var el = e.target.closest('[data-act]');
  if (!el) return;
  el.classList.add('aktiv');
  var tt = document.getElementById('toast'); if (tt) { tt.style.opacity = 1; setTimeout(function () { tt.style.opacity = 0; }, 1500); }
  setTimeout(function () { el.classList.remove('aktiv'); }, 600);
  location.href = 'tidpaasted://' + el.getAttribute('data-act') + '?n=' + encodeURIComponent(el.getAttribute('data-n') || '') + '&y=' + Math.max(0, Math.round(window.scrollY)) + '&t=' + Date.now();
});
`;

// Bygger oversiktssiden: toppsum, nøkkeltall, handlingsknapper og ett kort per dag.
// c = { sted, fra, til, dager, S, innst, svar, manuell, y }
function byggOversiktHtml(c) {
  const aktive = c.dager.filter(d => !d.hopp);
  const snitt = aktive.length ? c.S.timer / aktive.length : 0;
  const viaAnnet = aktive.filter(d => c.svar[d.nøkkel + "|før"] === true).length;
  const sisteDag = new Date(c.til.getTime() - 1);
  const sumTimer = tidMs(c.S.timer);
  const kort = c.dager
    .map(d => {
      const endret = c.manuell[d.nøkkel] && (c.manuell[d.nøkkel].start || c.manuell[d.nøkkel].slutt || c.manuell[d.nøkkel].lunsj !== undefined);
      const tider = d.rader.map(r => `${hm(r.inn)} – ${hmUt(r.ut, d.dato)}`).join("<br>");
      const faktisk = d.rader.map(r => `${hm(r.innEksakt)} – ${hmUt(r.utEksakt, d.dato)}`).join(" · ");
      const merker = [];
      if (d.notat) merker.push(`<div class="merke">${esc(d.notat)}</div>`);
      if (endret) merker.push(`<div class="merke grå">Endret manuelt</div>`);
      if (d.hopp) merker.push(`<div class="merke grå">Utelatt fra timelisten</div>`);
      // Advarsler: ting som ofte er feil i dataene
      const adv = [];
      const brutto = d.timerMs + d.lunsjMin * MIN;
      if (d.rader.some(r => hmUt(r.ut, d.dato) === "24:00")) adv.push("Dagen varer ut døgnet – sjekk sluttid");
      else if (d.timerMs > 10 * 3600000) adv.push("Lang dag (over 10 timer) – sjekk tidene");
      if (d.lunsjMin === 0 && brutto > 6 * 3600000 && d.rader.length === 1) adv.push("Over 6 timer uten lunsj");
      if ([0, 6].includes(d.dato.getDay())) adv.push("Helgedag");
      if (!d.hopp && adv.length) merker.push(`<div class="merke adv">⚠︎ ${esc(adv.join(" · "))}</div>`);
      const nt = c.notat ? c.notat(d.nøkkel) : { tekst: "", bilder: [] };
      if (nt.tekst) merker.push(`<div class="merke blå">${esc(nt.tekst.length > 160 ? nt.tekst.slice(0, 159) + "…" : nt.tekst)}</div>`);
      if (nt.bilder.length)
        merker.push(
          `<div class="tum">${nt.bilder.map((b, i) => (b.url ? `<img src="${b.url}" data-act="bilde" data-n="${esc(d.nøkkel)}~${i}">` : "")).join("")}</div>`
        );
      (c.linjer ? c.linjer(d.nøkkel) : []).forEach(t => merker.push(`<div class="merke blå">${esc(t)}</div>`));
      const antallNotat = (nt.tekst ? 1 : 0) + nt.bilder.length;
      return `<div class="dag${d.hopp ? " hopp" : ""}" data-act="dag" data-n="${esc(d.nøkkel)}">
  <div class="dato"><b>${d.dato.getDate()}</b><span>${UKEDAG[d.dato.getDay()]} ${MÅNED[d.dato.getMonth()]}</span></div>
  <div><div class="tid">${tider}</div><div class="faktisk">Faktisk ${faktisk} · lunsj ${d.lunsjMin} min</div></div>
  <div class="timer">${tidMs(d.timerMs)}</div>
  ${merker.join("")}
  <div class="pille" data-act="notat" data-n="${esc(d.nøkkel)}">${antallNotat ? "✎ Notat og bilder" : "＋ Notat / bilde"}</div>
</div>`;
    })
    .join("\n");

  const html = `<!doctype html><html lang="nb"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<style>
${OVERSIKT_CSS}
.testbanner{background:#ff9500;color:#000;text-align:center;font-weight:600;font-size:13px;padding:6px 8px;position:sticky;top:0;z-index:5}
</style></head><body>
${c.test ? '<div class="testbanner">🧪 TESTMODUS – ekte data er ikke berørt</div>' : ""}
<div class="topp">
  <div class="sted">${esc(c.sted)}</div>
  <div class="sum">${sumTimer}</div>
  <div class="periode">${dm(c.fra)} – ${dmy(sisteDag)} · ${aktive.length} dager${c.innst.sats ? " · " + kr(c.S.sum) : ""}</div>
  ${c.forrige ? `<div class="periode">${esc(c.forrige)}</div>` : ""}
  ${c.låst ? `<div class="periode">${c.låst.låst === false ? "🔓 Innsendt versjon (åpnet for endring)" : "🔒 Låst"} · sendt ${dmy(new Date(c.låst.låstTid))} · versjon ${c.låst.versjon}${c.låsModus ? " · kun visning" : ""}</div>` : ""}
  ${c.dataTil ? `<div class="periode${dagStart(c.dataTil) < dagStart(sisteDag) && dagStart(c.dataTil) < dagStart(new Date()) ? " dataadv" : ""}">Data t.o.m. ${dmy(c.dataTil)} · ${esc(c.datafil || "")}</div>` : ""}
</div>
<div class="nokkel">
  <div><b>${tidMs(snitt)}</b><span>snitt per dag</span></div>
  <div><b>${tidMs(c.S.lunsj)}</b><span>lunsj totalt</span></div>
  <div><b>${viaAnnet}</b><span>via annet sted</span></div>
</div>
<div class="knapper">
  <div class="knapp h" data-act="pdfAg">PDF – arbeidsgiver<small>dato, inn, ut, lunsj, timer</small></div>
  <div class="knapp" data-act="pdf">PDF – privat<small>med lønn og notater</small></div>
  <div class="knapp" data-act="xlsx">Regneark (.xlsx)<small>med formler</small></div>
  <div class="knapp" data-act="rapport">Dagsrapport (PDF)<small>kommentarer og bilder per dag</small></div>
  <div class="knapp" data-act="prosjektrapport">Prosjektrapport (PDF)<small>underkategorier og datoer</small></div>
  <div class="knapp" data-act="logg">Innsendingslogg<small>${c.antallLogg || 0} oppføringer</small></div>
  <div class="knapp" data-act="avvik">Sjekk avvik<small>${c.antallAvvik ? c.antallAvvik + " å se på" : "ingen funnet"}</small></div>
  <div class="knapp" data-act="las">${c.låst ? "🔒 Lås opp" : "Lås perioden"}<small>${c.låst ? "for å endre timer og tider" : "fryser timer og tider"}</small></div>
  <div class="knapp" data-act="innst">Innstillinger<small>sats, lunsj, sikkerhetskopi</small></div>
</div>
<h2>Dager · trykk for å endre</h2>
${kort}
<div id="toast" style="position:fixed;left:50%;bottom:24px;transform:translateX(-50%);background:#000c;color:#fff;padding:8px 14px;border-radius:999px;font-size:13px;opacity:0;transition:opacity .2s;pointer-events:none">Åpner …</div>
<div class="bunn">Lukk med ✕ øverst til venstre når du er ferdig</div>
<script>
${oversiktJs(c.y)}
</script>
</body></html>`;
  if (!c.kun) return html;
  // Kun visning: ingen knapper eller trykkflater
  return html
    .replace(/<div class="knapper">[\s\S]*?<\/div>\n<h2>/, "<h2>")
    .replace(/<div class="pille"[^>]*>[^<]*<\/div>/g, "")
    .replace(/ data-act="[^"]*"/g, "")
    .replace(/<div id="toast"[\s\S]*?<\/div>\n/, "")
    .replace("Dager · trykk for å endre", "Dager");
}

// Forside uten tidslinje: status, knapper og siste registrerte dager. c = { sted, dato, stor, liten, tiles[[verdi,tekst]], knapper[[act,tittel,under,hoved]], kort[...], y }
function byggForsideHtml(c) {
  const kort = c.kort
    .map(k => {
      const merker = k.linjer.map(t => `<div class="merke blå">${esc(t)}</div>`).concat(k.notat ? [`<div class="merke blå">${esc(k.notat.length > 160 ? k.notat.slice(0, 159) + "…" : k.notat)}</div>`] : []);
      return `<div class="dag" data-act="dag" data-n="${esc(k.nøk)}">
  <div class="dato"><b>${k.dato.getDate()}</b><span>${UKEDAG[k.dato.getDay()]} ${MÅNED[k.dato.getMonth()]}</span></div>
  <div><div class="tid">${esc(k.tid)}</div><div class="faktisk">${esc(k.info)}</div></div>
  <div class="timer">${esc(k.timer)}</div>
  ${merker.join("")}
  <div class="pille" data-act="notat" data-n="${esc(k.nøk)}">${k.antallNotat ? "✎ Notat og bilder" : "＋ Notat / bilde"}</div>
</div>`;
    })
    .join("\n");
  return `<!doctype html><html lang="nb"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<style>
${OVERSIKT_CSS}
.lenker{display:flex;flex-wrap:wrap;gap:8px;justify-content:center;margin:14px 16px 0}.lenker .pille{grid-column:auto;font-size:14px;padding:9px 14px}
.stk{margin:12px 16px;background:#fff;border:2px solid #0a84ff;border-radius:18px;padding:14px}
.stl{font-size:12px;font-weight:600;color:#0a84ff}.stt{font-size:28px;font-weight:700;margin:2px 0;color:#111}.sts{font-size:14px;color:#6c6c70;margin-bottom:12px}
.stb{background:#0a84ff;color:#fff;border-radius:14px;padding:18px 10px;text-align:center;margin-bottom:8px;cursor:pointer}
.stb b{display:block;font-size:18px}.stb small{display:block;font-size:12px;opacity:.9;margin-top:2px}
.stb.b2{background:#e5f0ff;color:#0a64d0}.stb:active,.stav:active{opacity:.6}
.stav{background:#f2f2f7;color:#6c6c70;border-radius:12px;padding:11px;text-align:center;font-size:14px;cursor:pointer}
.testbanner{background:#ff9500;color:#000;text-align:center;font-weight:600;font-size:13px;padding:6px 8px;position:sticky;top:0;z-index:5}
</style></head><body>
${c.test ? '<div class="testbanner">🧪 TESTMODUS – ekte data er ikke berørt</div>' : ""}
<div class="topp">
  <div class="sted">${esc(c.sted)}</div>
  <div class="sum${c.stor.length > 9 ? " liten" : ""}">${esc(c.stor)}</div>
  <div class="periode">${esc(c.dato)}</div>
  ${c.liten ? `<div class="periode">${esc(c.liten)}</div>` : ""}
  ${c.sist ? `<div class="periode">${esc(c.sist)}</div>` : ""}
  ${c.varsel ? `<div class="periode dataadv">${esc(c.varsel)}</div>` : ""}
</div>
${c.stort ? `<div class="stk"><div class="stl">${esc(c.stort.etikett)}</div><div class="stt">${esc(c.stort.tittel)}</div><div class="sts">${esc(c.stort.sub)}</div>
${c.stort.knapper.map((k, i) => `<div class="stb${i ? " b2" : ""}" data-act="${k[0]}"><b>${esc(k[1])}</b><small>${esc(k[2])}</small></div>`).join("\n")}
<div class="stav" data-act="${c.stort.avslutt[0]}">${esc(c.stort.avslutt[1])}</div></div>` : ""}
${c.tiles.length ? `<div class="nokkel">
${c.tiles.map(t => `  <div><b>${esc(t[0])}</b><span>${esc(t[1])}</span></div>`).join("\n")}
</div>` : ""}
${c.stripeHtml || ""}
${(c.grupper || [{ knapper: c.knapper }])
  .map(
    g => `${g.tittel ? `<h2>${esc(g.tittel)}</h2>` : ""}<div class="knapper">
${g.knapper.map(k => `  <div class="knapp${k[3] ? " h" : ""}" data-act="${k[0]}"${k[4] ? ` data-n="${esc(k[4])}"` : ""}>${esc(k[1])}<small>${esc(k[2])}</small></div>`).join("\n")}
</div>`
  )
  .join("\n")}
${c.lenker ? `<div class="lenker">${c.lenker.map(l => `<span class="pille" data-act="${l[0]}">${esc(l[1])}</span>`).join("")}</div>` : ""}
<h2>${esc(c.tittelKort || "Siste registrerte dager · trykk for å endre")}</h2>
${kort || `<div class="bunn">${esc(c.tomTekst || "Ingen registreringer ennå. Stemple inn for å komme i gang.")}</div>`}
<div id="toast" style="position:fixed;left:50%;bottom:24px;transform:translateX(-50%);background:#000c;color:#fff;padding:8px 14px;border-radius:999px;font-size:13px;opacity:0;transition:opacity .2s;pointer-events:none">Åpner …</div>
<div class="bunn">Lukk med ✕ øverst til venstre for å avslutte</div>
<script>
${oversiktJs(c.y)}${c.poll ? "\nsetInterval(function(){location.href='tidpaasted://oppdater?n=&y='+Math.max(0,Math.round(window.scrollY))+'&t='+Date.now()},30000);" : ""}
</script>
</body></html>`;
}
// ==== OVERSIKT (HTML) SLUTT


// Viser kart (Leaflet i WebView). Trykk på kartet eller en blå prikk (besøkt sted) for å velge.
async function velgPåKart(klynger, tittel, radius) {
  const punkter = klynger.slice(0, 200).map(k => [k.loc.lat, k.loc.lon]);
  const html = `<!doctype html><html><head>
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css">
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
<style>
html,body{height:100%;margin:0;background:#fff}
#map{position:absolute;top:0;left:0;right:0;bottom:0}
#bar{position:absolute;z-index:1000;left:0;right:0;bottom:0;padding:12px 12px 28px;background:rgba(255,255,255,.92);color:#000;text-align:center;font:16px -apple-system,sans-serif}
button{font-size:17px;padding:10px 18px}
</style></head><body>
<div id="map"></div>
<div id="bar"><div id="msg">Trykk på kartet for å velge ${tittel}</div><br><button id="ok" disabled>Bruk dette stedet</button></div>
<script>
var pts = ${JSON.stringify(punkter)};
var sel = null, ring = null, map = null;
if (typeof L === 'undefined') {
  document.getElementById('msg').textContent = 'Kartet kunne ikke lastes. Sjekk nett, trykk Lukk og prøv igjen.';
} else {
  map = L.map('map');
  var carto = L.tileLayer('https://basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}.png?key=${CARTO_KEY}',
    {maxZoom: 19, attribution: '© OpenStreetMap © CARTO'}).addTo(map);
  var osm = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    {maxZoom: 19, attribution: '© OpenStreetMap'});
  var topo = L.tileLayer('https://cache.kartverket.no/v1/wmts/1.0.0/topo/default/webmercator/{z}/{y}/{x}.png',
    {maxZoom: 18, attribution: '© Kartverket (CC BY 4.0)'});
  L.control.layers({'CARTO Voyager': carto, 'OpenStreetMap': osm, 'Kartverket topo': topo}).addTo(map);
  var velg = function (ll) {
    sel = ll;
    if (ring) ring.remove();
    ring = L.circle(ll, {radius: ${radius}, color: '#d33'}).addTo(map);
    document.getElementById('ok').disabled = false;
    document.getElementById('msg').textContent = ll.lat.toFixed(5) + ', ' + ll.lng.toFixed(5);
  };
  pts.forEach(function (p) {
    L.circleMarker(p, {radius: 6, color: '#06c', weight: 2, fillOpacity: 0.5, bubblingMouseEvents: false})
      .addTo(map).on('click', function () { velg(L.latLng(p[0], p[1])); });
  });
  map.on('click', function (e) { velg(e.latlng); });
  document.getElementById('ok').onclick = function () {
    document.getElementById('msg').textContent = 'Valgt – trykk Lukk øverst for å se resultatet';
    location.href = 'tidpaasted://valgt?lat=' + sel.lat + '&lon=' + sel.lng;
  };
  var tilpass = function () {
    map.invalidateSize();
    if (pts.length) map.fitBounds(pts, {padding: [30, 30], maxZoom: 16}); else map.setView([69.65, 18.96], 12);
  };
  tilpass();
  window.addEventListener('resize', function () { map.invalidateSize(); });
  setTimeout(function () { map.invalidateSize(); if (!sel) tilpass(); }, 400);
}
</script></body></html>`;

  const wv = new WebView();
  let valgt = null;
  // Knappen i kartet navigerer til tidpaasted://valgt?lat=..&lon=.. – vi fanger og blokkerer den
  wv.shouldAllowRequest = req => {
    const m = /^tidpaasted:\/\/valgt\?lat=(-?[\d.]+)&lon=(-?[\d.]+)/.exec(req.url);
    if (m) {
      valgt = { lat: +m[1], lon: +m[2] };
      return false;
    }
    return true;
  };
  await wv.loadHTML(html);
  await wv.present(true); // ferdig når du lukker kartet
  return valgt;
}



// ==== RUTEKART START
// Viser reiseruta for én dag på kart (Leaflet i WebView): nummererte stopp, linjer mellom dem og en liste nederst.
async function visRute(d, rå, besøk, rute, jobb, innst) {
  const r = ruteFor(rå, besøk, rute, jobb, innst.hjem);
  if (!r.stopp.length) {
    await melding("Ingen rute", "Fant ingen steder å tegne for denne dagen.");
    return;
  }
  const stopp = [];
  for (const s of r.stopp) {
    const navn = s.rolle === "jobb" ? jobb.navn : s.rolle === "hjem" ? "Hjemme" : await navnFor(s.loc, innst);
    const a = s.start < r.fraT ? r.fraT : s.start; // klipp lange opphold til visningsvinduet
    const b = s.end > r.tilT ? r.tilT : s.end;
    stopp.push({ lat: s.loc.lat, lon: s.loc.lon, rolle: s.rolle, navn, fra: hm(a), til: hmUt(b, d.dato), min: Math.round((b - a) / MIN) });
  }
  const linjer = r.legs.map(l => ({
    pts: l.pts.map(q => [q.lat, q.lon]),
    type: l.type,
    modus: l.modus,
    km: l.meter ? Math.round(l.meter / 100) / 10 : 0,
    min: l.min,
    fra: l.fra,
  }));
  const harUkjent = linjer.some(l => l.type !== "sti");
  const data = JSON.stringify({ stopp, linjer }).replace(/</g, "\\u003c");
  const tittel = `${UKEDAG[d.dato.getDay()]} ${dmy(d.dato)}`;
  const html = `<!doctype html><html><head>
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css">
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
<style>
:root{color-scheme:light dark;--bg:#fff;--fg:#111;--mut:#6b6b72;--line:#e3e3e8}
@media (prefers-color-scheme:dark){:root{--bg:#1c1c1e;--fg:#f2f2f7;--mut:#9a9aa1;--line:#3a3a3c}}
html,body{height:100%;margin:0;background:var(--bg);color:var(--fg);font:15px -apple-system,sans-serif}
#map{position:absolute;top:0;left:0;right:0;bottom:42%}
#panel{position:absolute;left:0;right:0;bottom:0;height:42%;overflow:auto;background:var(--bg);padding:10px 14px calc(20px + env(safe-area-inset-bottom));box-sizing:border-box;border-top:1px solid var(--line)}
h1{font-size:17px;margin:0 0 6px}
.rad{display:flex;gap:10px;align-items:flex-start;padding:7px 0;border-top:1px solid var(--line)}
.n{flex:none;width:24px;height:24px;border-radius:12px;color:#fff;text-align:center;line-height:24px;font-weight:700;font-size:13px}
.t b{display:block}.t span{color:var(--mut);font-size:13px}
.leg{color:var(--mut);font-size:13px;padding:2px 0 2px 34px}
.pin{width:26px;height:26px;border-radius:13px;color:#fff;text-align:center;line-height:26px;font-weight:700;font-size:13px;border:2px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,.5)}
.merk{font-size:12px;color:var(--mut);margin:4px 0}
</style></head><body>
<div id="map"></div>
<div id="panel"><h1>${esc(tittel)}</h1>
<div class="merk" id="info"></div><div id="liste"></div></div>
<script>
var D = ${data};
var FARGE = {jobb:'#e5403a', hjem:'#2fa84f', annet:'#0a84ff'};
var MODUS = {WALKING:'til fots', IN_PASSENGER_VEHICLE:'bil', IN_VEHICLE:'bil', CYCLING:'sykkel', IN_BUS:'buss', IN_TRAM:'trikk', IN_TRAIN:'tog', FLYING:'fly', IN_SUBWAY:'t-bane', IN_FERRY:'ferge', RUNNING:'løping', MOTORCYCLING:'motorsykkel'};
var liste = document.getElementById('liste');
var html = '';
D.stopp.forEach(function (s, i) {
  html += '<div class="rad"><div class="n" style="background:' + FARGE[s.rolle] + '">' + (i + 1) + '</div><div class="t"><b>' + s.navn.replace(/</g,'&lt;') + '</b><span>' + s.fra + ' – ' + s.til + ' · ' + s.min + ' min</span></div></div>';
  var l = D.linjer.filter(function (x) { return x.fra === i; })[0];
  if (l) {
    var m = MODUS[l.modus] || '';
    html += '<div class="leg">↓ ' + l.min + ' min' + (m ? ' · ' + m : '') + (l.km ? ' · ' + l.km + ' km' : '') + (l.type === 'ukjent' ? ' · rute ikke registrert' : '') + '</div>';
  }
});
liste.innerHTML = html;
var ukjent = D.linjer.some(function (l) { return l.type !== 'sti'; });
document.getElementById('info').textContent = ukjent ? 'Stiplet linje = rett strek mellom registrerte steder (selve veien er ikke i dataene).' : '';
if (typeof L === 'undefined') {
  document.getElementById('map').innerHTML = '<p style="padding:20px">Kartet kunne ikke lastes. Sjekk nett, lukk og prøv igjen. Listen under viser likevel stoppene.</p>';
} else {
  var map = L.map('map');
  var carto = L.tileLayer('https://basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}.png?key=${CARTO_KEY}', {maxZoom: 19, attribution: '© OpenStreetMap © CARTO'}).addTo(map);
  var osm = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {maxZoom: 19, attribution: '© OpenStreetMap'});
  var topo = L.tileLayer('https://cache.kartverket.no/v1/wmts/1.0.0/topo/default/webmercator/{z}/{y}/{x}.png', {maxZoom: 18, attribution: '© Kartverket (CC BY 4.0)'});
  L.control.layers({'CARTO Voyager': carto, 'OpenStreetMap': osm, 'Kartverket topo': topo}).addTo(map);
  var alle = [];
  D.linjer.forEach(function (l) {
    var pts = l.pts;
    pts.forEach(function (p) { alle.push(p); });
    L.polyline(pts, l.type === 'ukjent' ? {color: '#888', weight: 3, dashArray: '6,8'} : {color: '#0a84ff', weight: 4, opacity: .85}).addTo(map);
  });
  D.stopp.forEach(function (s, i) {
    alle.push([s.lat, s.lon]);
    L.marker([s.lat, s.lon], {icon: L.divIcon({className: '', html: '<div class="pin" style="background:' + FARGE[s.rolle] + '">' + (i + 1) + '</div>', iconSize: [26, 26], iconAnchor: [13, 13]})}).addTo(map);
  });
  var tilpass = function () { map.invalidateSize(); map.fitBounds(alle, {padding: [40, 40], maxZoom: 16}); };
  tilpass();
  window.addEventListener('resize', function () { map.invalidateSize(); });
  setTimeout(tilpass, 400);
}
</script></body></html>`;
  const wv = new WebView();
  await wv.loadHTML(html);
  await wv.present(true); // ferdig når du lukker kartet
}
// ==== RUTEKART SLUTT

// ==== KARTBILDE START
// Samler stedene du var innom før eller under jobb (alle aktive dager) og lager ett nummerert kart til privat-PDF.
// Kartet tegnes med OpenStreetMap-fliser (krever nett) + reiserute og pinner. Uten nett tegnes det på lys bakgrunn.
async function samleKartData(dager, rå, alleBesøk, rute, jobb, innst) {
  const steder = []; // { loc, antall, datoer[] }
  const linjer = [];
  for (const d of dager.filter(x => !x.hopp)) {
    const rd = rå.find(x => x.nøkkel === d.nøkkel);
    if (!rd || rd.manuellDag || !rd.blokker.length) continue;
    const slutt = +rd.blokker[rd.blokker.length - 1].e;
    const r = ruteFor(rd, alleBesøk, rute, jobb, innst.hjem);
    const med = r.stopp.map(s => s.rolle === "annet" && +s.start < slutt);
    r.stopp.forEach((s, i) => {
      if (!med[i]) return;
      let p = steder.find(x => dist(x.loc, s.loc) <= RADIUS_JOBB);
      if (!p) steder.push((p = { loc: s.loc, antall: 0, datoer: [] }));
      p.antall++;
      p.datoer.push(dm(d.dato));
    });
    const inni = i => +r.stopp[i].start < slutt && (r.stopp[i].rolle !== "annet" || med[i]);
    r.legs.forEach(l => {
      if (inni(l.fra) && inni(l.til)) linjer.push(l.pts);
    });
  }
  if (!steder.length) return null;
  steder.sort((a, b) => b.antall - a.antall);
  for (const s of steder) s.navn = await navnFor(s.loc, innst);
  return { steder, linjer };
}

// Bildet: { b64, w, h }, eller null hvis tegning ikke er mulig
async function lagKartBilde(k, jobb, innst) {
  const W = 1000;
  const H = 640;
  try {
    const pts = [{ lat: jobb.lat, lon: jobb.lon }];
    if (innst.hjem) pts.push(innst.hjem);
    k.steder.forEach(s => pts.push(s.loc));
    k.linjer.forEach(l => l.forEach(q => pts.push(q)));
    const mx = lon => ((lon + 180) / 360);
    const my = lat => {
      const r = (lat * Math.PI) / 180;
      return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2;
    };
    const xs = pts.map(p => mx(p.lon));
    const ys = pts.map(p => my(p.lat));
    const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
    let z = 17;
    while (z > 2 && ((maxX - minX) * 256 * Math.pow(2, z) > W * 0.84 || (maxY - minY) * 256 * Math.pow(2, z) > H * 0.84)) z--;
    const N = 256 * Math.pow(2, z);
    const cx = ((minX + maxX) / 2) * N;
    const cy = ((minY + maxY) / 2) * N;
    const ox = cx - W / 2;
    const oy = cy - H / 2;
    const px = p => new Point(mx(p.lon) * N - ox, my(p.lat) * N - oy);
    const dc = new DrawContext();
    dc.size = new Size(W, H);
    dc.respectScreenScale = false;
    dc.opaque = true;
    dc.setFillColor(new Color("#e9e9ee"));
    dc.fillRect(new Rect(0, 0, W, H));
    // Fliser (OpenStreetMap)
    const tx0 = Math.floor(ox / 256), tx1 = Math.floor((ox + W) / 256);
    const ty0 = Math.floor(oy / 256), ty1 = Math.floor((oy + H) / 256);
    const lastere = [];
    for (let tx = tx0; tx <= tx1; tx++)
      for (let ty = ty0; ty <= ty1; ty++) {
        if (ty < 0 || tx < 0 || tx >= Math.pow(2, z) || ty >= Math.pow(2, z)) continue;
        lastere.push(
          (async () => {
            try {
              const rq = new Request(`https://tile.openstreetmap.org/${z}/${tx}/${ty}.png`);
              rq.headers = { "User-Agent": "Timeregistrering-Scriptable/1.0 (personlig bruk)" };
              rq.timeoutInterval = 10;
              const img = await rq.loadImage();
              dc.drawImageInRect(img, new Rect(tx * 256 - ox, ty * 256 - oy, 256, 256));
              return true;
            } catch (e) {
              return false;
            }
          })()
        );
      }
    const ok = (await Promise.all(lastere)).filter(Boolean).length;
    dbg(`kart: zoom ${z}, ${ok}/${lastere.length} fliser`);
    // Reiserute
    dc.setLineWidth(5);
    dc.setStrokeColor(new Color("#0a84ff", 0.75));
    k.linjer.forEach(l => {
      if (l.length < 2) return;
      const path = new Path();
      path.move(px(l[0]));
      l.slice(1).forEach(q => path.addLine(px(q)));
      dc.addPath(path);
      dc.strokePath();
    });
    // Pinner: hjem (H), jobb (J) og nummererte steder
    const pinne = (p, tekst, farge) => {
      const c = px(p);
      const r = new Rect(c.x - 20, c.y - 20, 40, 40);
      dc.setFillColor(new Color(farge));
      dc.fillEllipse(r);
      dc.setStrokeColor(Color.white());
      dc.setLineWidth(4);
      dc.strokeEllipse(r);
      dc.setTextColor(Color.white());
      dc.setFont(Font.boldSystemFont(24));
      dc.setTextAlignedCenter();
      dc.drawTextInRect(String(tekst), new Rect(c.x - 20, c.y - 15, 40, 34));
    };
    if (innst.hjem) pinne(innst.hjem, "H", "#2fa84f");
    pinne({ lat: jobb.lat, lon: jobb.lon }, "J", "#e5403a");
    k.steder.forEach((s, i) => pinne(s.loc, i + 1, "#0a84ff"));
    // Kildehenvisning (kreves av OpenStreetMap)
    dc.setFont(Font.systemFont(16));
    dc.setTextColor(new Color("#333333"));
    dc.setTextAlignedRight();
    dc.drawTextInRect("© OpenStreetMap-bidragsytere", new Rect(0, H - 24, W - 8, 22));
    const bilde = dc.getImage();
    return { b64: Data.fromJPEG(bilde, 0.82).toBase64String(), w: W, h: H, fliser: ok, av: lastere.length };
  } catch (e) {
    dbg("kart feilet: " + (e && e.message ? e.message : e));
    return null;
  }
}

// Alt til PDF: bilde (hvis mulig) + tegnforklaring
async function byggKart(dager, rå, alleBesøk, rute, jobb, innst) {
  const k = await samleKartData(dager, rå, alleBesøk, rute, jobb, innst);
  if (!k) return null;
  const bilde = await lagKartBilde(k, jobb, innst);
  return {
    bilde,
    legend: k.steder.map((s, i) => ({ nr: i + 1, navn: s.navn, antall: s.antall, datoer: s.datoer })),
  };
}
// ==== KARTBILDE SLUTT


// ==== NOTATER OG BILDER START
// Lagres lokalt i Scriptable-mappen: timereg/notater.json og bilder som JPEG (maks 1000 px) + miniatyr (240 px).
let DATAMAPPE = null;
// Testmodus: egen datamappe («Data_TEST») og egne innstillinger, så de ekte dataene aldri røres
let TESTMODUS = false;
const NOTATDIR = () => DATAMAPPE || fm.joinPath(fm.documentsDirectory(), TESTMODUS ? "timereg_TEST" : "timereg");

// Peker data (notater, bilder, logg) til «Data» i den faste mappen, flytter gamle filer dit én gang
// og laster ned filer som ligger i iCloud men ikke er hentet til telefonen.
async function settDatamappe(innst) {
  const ny = fm.joinPath(fastMappe(innst), TESTMODUS ? "Data_TEST" : "Data");
  const gammel = fm.joinPath(fm.documentsDirectory(), "timereg");
  try {
    if (!fm.fileExists(ny)) {
      fm.createDirectory(ny, true);
      if (TESTMODUS) {
        // Første gang: fyll testmappen med en kopi av de ekte dataene
        const ekte = fm.joinPath(fastMappe(innst), "Data");
        if (fm.fileExists(ekte))
          for (const f of fm.listContents(ekte)) {
            if (f === "Backup" || /^\./.test(f)) continue;
            try {
              fm.copy(fm.joinPath(ekte, f), fm.joinPath(ny, f));
            } catch (e) {}
          }
      }
    }
    const merke = fm.joinPath(gammel, ".flyttet");
    if (!TESTMODUS && ny !== gammel && fm.fileExists(gammel) && !fm.fileExists(merke)) {
      for (const f of fm.listContents(gammel)) {
        const t = fm.joinPath(ny, f);
        if (!fm.fileExists(t)) fm.copy(fm.joinPath(gammel, f), t);
      }
      fm.writeString(merke, "flyttet til " + ny);
    }
    DATAMAPPE = ny;
    // Bare plassholdere (.navn.icloud) trenger nedlasting. Å sjekke hver eneste bildefil gjorde oppstarten treg.
    const plass = fm.listContents(ny).filter(f0 => /^\..*\.icloud$/.test(f0)).map(f0 => f0.slice(1, -7));
    for (const f of plass.filter(x => /\.json$/.test(x))) {
      try {
        await fm.downloadFileFromiCloud(fm.joinPath(ny, f));
      } catch (e) {}
    }
    const bilder = plass.filter(x => !/\.json$/.test(x));
    if (bilder.length)
      (async () => {
        for (const f of bilder) {
          try {
            await fm.downloadFileFromiCloud(fm.joinPath(ny, f));
          } catch (e) {}
        }
      })();
  } catch (e) {
    DATAMAPPE = null; // faller tilbake til lokal mappe
  }
  notater = null;
  logg = null;
  manuellData = null;
  stedsnavn = null;
  perioder = null;
  låste = null;
  synkData = null;
  for (const k of Object.keys(tumCache)) delete tumCache[k];
}
const NOTATFIL = () => fm.joinPath(NOTATDIR(), "notater.json");
let notater = null;

function lastNotater() {
  if (notater) return notater;
  notater = {};
  try {
    if (fm.fileExists(NOTATFIL())) notater = JSON.parse(fm.readString(NOTATFIL())) || {};
    if (Array.isArray(notater)) notater = {};
  } catch (e) {
    notater = {};
  }
  return notater;
}
function lagreNotater() {
  if (LÅST_MODUS) return;
  if (!fm.fileExists(NOTATDIR())) fm.createDirectory(NOTATDIR(), true);
  fm.writeString(NOTATFIL(), JSON.stringify(notater));
}
const notatNøkkel = (sted, nøk) => `${sted}|${nøk}`;
function hentNotat(sted, nøk) {
  const n = lastNotater()[notatNøkkel(sted, nøk)];
  return { tekst: (n && n.tekst) || "", felles: (n && n.felles) || "", bilder: (n && n.bilder) || [], pnotater: (n && n.pnotater) || [] };
}
function settNotat(sted, nøk, n) {
  const k = notatNøkkel(sted, nøk);
  if (!n.tekst && !n.felles && !n.bilder.length && !(n.pnotater && n.pnotater.length)) delete lastNotater()[k];
  else lastNotater()[k] = n;
  lagreNotater();
}
const bildeDelt = b => !!(b && (b.p || b.f));
const notatTekstAlle = n => [n.tekst, n.felles, ...(n.pnotater || []).map(t => `${t.p}: ${t.t}`)].filter(Boolean).join("\n");
const bildeSti = (id, tum) => fm.joinPath(NOTATDIR(), id + (tum ? "_t" : "") + ".jpg");

// Skalerer ned og tegner på nytt (normaliserer også rotasjon)
function skalerBilde(img, maks) {
  const w = img.size.width;
  const h = img.size.height;
  const f = Math.min(1, maks / Math.max(w, h));
  const nw = Math.max(1, Math.round(w * f));
  const nh = Math.max(1, Math.round(h * f));
  const dc = new DrawContext();
  dc.size = new Size(nw, nh);
  dc.respectScreenScale = false;
  dc.opaque = true;
  dc.drawImageInRect(img, new Rect(0, 0, nw, nh));
  return dc.getImage();
}

// Hvert bilde hører til et prosjekt (og evt. underkategori): { id, p, u }
const bildeTekst = b => (b && b.p ? `${b.p}${b.u ? " › " + b.u : ""}` : b && b.f ? "Felles" : "Privat");
async function velgBildeProsjekt(sted, nøk) {
  const par = [];
  const ny = (p, u) => {
    if (p && !par.some(x => x.p === p && x.u === (u || ""))) par.push({ p, u: u || "" });
  };
  const ak = lastMan().aktiv;
  if (ak && ak.sted === sted && ak.nøk === nøk) ny(ak.p, ak.u);
  hentReg(sted, nøk).linjer.forEach(l => ny(l.p, l.u));
  const a = new GAlert();
  a.title = "Hvilket prosjekt hører bildet til?";
  par.forEach(x => a.addAction(bildeTekst(x)));
  a.addAction("Annet prosjekt …");
  const v = await sheetMedAvbryt(a, par.length + 1, "Avbryt");
  if (v < 0) return undefined;
  if (v < par.length) return par[v];
  const r = await velgPU(false);
  if (!r || !r.p) return undefined;
  const m = lastMan();
  const siste = m.siste;
  noterProsjekt(r.p, r.u);
  m.siste = siste;
  lagreMan();
  return { p: r.p, u: r.u || "" };
}

async function leggTilBilde(sted, nøk, kilde) {
  const pu = await velgBildeProsjekt(sted, nøk);
  if (!pu) return false;
  return !!(await leggTilBildeMed(sted, nøk, kilde, pu));
}
// Henter bildet (kamera eller bibliotek) og knytter det til prosjektet. Returnerer id eller null.
// Henter et bilde fra kamera/bibliotek og lagrer fil + miniatyr. Gir id eller null.
async function skaffBildeFil(kilde) {
  let img = null;
  pickerStart();
  try {
    img = kilde === "kamera" ? await Photos.fromCamera() : await Photos.fromLibrary();
  } catch (e) {
    img = null;
  }
  pickerSlutt();
  if (!img) return null;
  if (!fm.fileExists(NOTATDIR())) fm.createDirectory(NOTATDIR(), true);
  const id = "b" + Date.now().toString(36) + Math.floor(Math.random() * 1296).toString(36);
  fm.write(bildeSti(id, false), Data.fromJPEG(skalerBilde(img, 1000), 0.8));
  fm.write(bildeSti(id, true), Data.fromJPEG(skalerBilde(img, 360), 0.7));
  return id;
}
async function leggTilBildeMed(sted, nøk, kilde, pu) {
  const id = await skaffBildeFil(kilde);
  if (!id) return null;
  const n = hentNotat(sted, nøk);
  n.bilder.push(pu.f ? { id, p: "", u: "", k: "", f: true } : pu.p ? { id, p: pu.p, u: pu.u || "", k: "" } : { id, p: "", u: "", k: "" });
  settNotat(sted, nøk, n);
  return id;
}

function fjernBilde(sted, nøk, i) {
  const n = hentNotat(sted, nøk);
  const b = n.bilder.splice(i, 1)[0];
  if (b) {
    fjernBildefiler(b.id);
    n.bilder.forEach(x => {
      if (x.fo === b.id) delete x.fo;
      if (x.pf === b.id) delete x.pf;
    });
  }
  settNotat(sted, nøk, n);
}

// Miniatyr som data-URL til oversikten (hurtigbufret)
const tumCache = {};
function tumUrl(id) {
  if (tumCache[id] === undefined) {
    try {
      tumCache[id] = "data:image/jpeg;base64," + fm.read(bildeSti(id, true)).toBase64String();
    } catch (e) {
      tumCache[id] = "";
    }
  }
  return tumCache[id];
}

async function redigerNotat(sted, d) {
  for (;;) {
    const n = hentNotat(sted, d.nøkkel);
    const a = new GAlert();
    a.title = `Notat – ${UKEDAG[d.dato.getDay()]} ${dmy(d.dato)}`;
    a.message = `${n.tekst ? n.tekst : "Ingen notat ennå."}\n${n.bilder.length ? n.bilder.map((b, i) => `Bilde ${i + 1}: ${bildeTekst(b)}`).join("\n") : "Ingen bilder"}`;
    a.addAction(n.tekst ? "Endre notat" : "Skriv notat");
    a.addAction("Legg til bilde fra bibliotek");
    a.addAction("Ta bilde");
    if (n.bilder.length) a.addAction("Fjern et bilde");
    if (n.bilder.length) a.addAction("Endre prosjekt på et bilde");
    if (n.tekst) a.addDestructiveAction("Slett notat");
    a.addAction("Avbryt");
    a.addCancelAction("Ferdig");
    const v = await visSheet(a);
    if (v < 0) return;
    let valg = ["skriv", "bibl", "kamera"];
    if (n.bilder.length) valg.push("fjern", "endre");
    if (n.tekst) valg.push("slett");
    const hva = valg[v];
    if (!hva) return;
    if (hva === "skriv") {
      const t = new GAlert();
      t.title = "Notat";
      t.addTextField("Skriv her", n.tekst);
      t.addAction("Lagre");
      t.addCancelAction("Avbryt");
      if ((await t.present()) === 0) {
        n.tekst = t.textFieldValue(0).trim();
        settNotat(sted, d.nøkkel, n);
      }
    } else if (hva === "bibl" || hva === "kamera") {
      await leggTilBilde(sted, d.nøkkel, hva);
    } else if (hva === "fjern") {
      const f = new GAlert();
      f.title = "Fjern hvilket bilde?";
      n.bilder.forEach((b, i) => f.addAction(`Bilde ${i + 1} · ${bildeTekst(b)}`));
      const i = await sheetMedAvbryt(f, n.bilder.length, "Lukk");
      if (i >= 0) fjernBilde(sted, d.nøkkel, i);
    } else if (hva === "endre") {
      const f = new GAlert();
      f.title = "Endre prosjekt på hvilket bilde?";
      n.bilder.forEach((b, i) => f.addAction(`Bilde ${i + 1} · ${bildeTekst(b)}`));
      const i = await sheetMedAvbryt(f, n.bilder.length, "Lukk");
      if (i >= 0) {
        const pu = await velgBildeProsjekt(sted, d.nøkkel);
        if (pu) {
          const n2 = hentNotat(sted, d.nøkkel);
          n2.bilder[i].p = pu.p;
          n2.bilder[i].u = pu.u;
          settNotat(sted, d.nøkkel, n2);
        }
      }
    } else if (hva === "slett") {
      n.tekst = "";
      settNotat(sted, d.nøkkel, n);
    }
  }
}
// Enkel feillogg (siste 150 linjer) i Data-mappen, til feilsøking: debug.txt
function dbg(msg) {
  try {
    const f = fm.joinPath(NOTATDIR(), "debug.txt");
    let t = "";
    try {
      if (fm.fileExists(f)) t = fm.readString(f);
    } catch (e) {}
    const l = t ? t.split("\n").slice(-150) : [];
    l.push(new Date().toTimeString().slice(0, 8) + " " + msg);
    fm.writeString(f, l.join("\n"));
  } catch (e) {}
}
// ==== NOTATER OG BILDER SLUTT

// ==== STEDSNAVN OG PERIODELAGRING START
// Egne navn på steder (f.eks. «Storgata 67» -> «Narvesen»). Gjelder alle steder innen 80 m.
const NAVNFIL = () => fm.joinPath(NOTATDIR(), "stedsnavn.json");
const NAVN_RADIUS = 80;
let stedsnavn = null;
let stedKandidater = []; // steder fra perioden som er åpen nå, så de kan gis navn fra innstillinger
function lastStedsnavn() {
  if (stedsnavn) return stedsnavn;
  stedsnavn = [];
  try {
    if (fm.fileExists(NAVNFIL())) {
      const o = JSON.parse(fm.readString(NAVNFIL()));
      if (Array.isArray(o)) stedsnavn = o.filter(x => x && typeof x.lat === "number" && typeof x.lon === "number" && x.navn);
    }
  } catch (e) {}
  return stedsnavn;
}
function lagreStedsnavn() {
  if (!fm.fileExists(NOTATDIR())) fm.createDirectory(NOTATDIR(), true);
  fm.writeString(NAVNFIL(), JSON.stringify(stedsnavn));
}
function aliasFor(loc) {
  let best = null;
  let bd = NAVN_RADIUS + 1;
  lastStedsnavn().forEach(x => {
    const d = dist(x, loc);
    if (d <= NAVN_RADIUS && d < bd) {
      bd = d;
      best = x.navn;
    }
  });
  return best;
}
function settAlias(loc, navn) {
  const l = lastStedsnavn();
  for (let i = l.length - 1; i >= 0; i--) if (dist(l[i], loc) <= NAVN_RADIUS) l.splice(i, 1);
  if (navn) l.push({ lat: loc.lat, lon: loc.lon, navn });
  lagreStedsnavn();
}
// Gir ett sted nytt navn. Tomt navn = tilbake til adressen. true = endret.
async function giNavn(loc, innst) {
  const nå = await navnFor(loc, innst);
  const adr = await adresseFor(loc);
  const t = new GAlert();
  t.title = "Gi stedet navn";
  t.message = `Adresse: ${adr}\nGjelder alle steder innen ${NAVN_RADIUS} m. La feltet stå tomt for å bruke adressen igjen.`;
  t.addTextField("f.eks. Narvesen", aliasFor(loc) || "");
  t.addAction("Lagre");
  t.addCancelAction("Avbryt");
  if ((await t.present()) < 0) return false;
  const n = t.textFieldValue(0).trim();
  if (n === (aliasFor(loc) || "")) return false;
  settAlias(loc, n);
  return true;
}
// steder = [{ loc }]. Ett sted: rett til navngiving. Flere: velg først.
async function velgOgGiNavn(steder, innst) {
  const unike = [];
  steder.forEach(s => {
    if (!unike.some(u => dist(u.loc, s.loc) <= NAVN_RADIUS)) unike.push(s);
  });
  if (!unike.length) {
    await melding("Ingen steder", "Ingen steder å gi navn.");
    return false;
  }
  if (unike.length === 1) return await giNavn(unike[0].loc, innst);
  const navn = [];
  for (const s of unike) navn.push(await navnFor(s.loc, innst));
  const a = new GAlert();
  a.title = "Hvilket sted?";
  navn.forEach(n => a.addAction(n));
  const v = await sheetMedAvbryt(a, navn.length, "Avbryt");
  return v >= 0 ? await giNavn(unike[v].loc, innst) : false;
}
// Innstillinger: egne navn og steder fra perioden som er åpen
async function stedsnavnMeny(innst) {
  for (;;) {
    const rader = lastStedsnavn().map(x => ({ loc: x, tekst: `${x.navn}` }));
    for (const s of stedKandidater) {
      if (aliasFor(s.loc) || (innst.hjem && dist(innst.hjem, s.loc) <= RADIUS_HJEM)) continue;
      if (rader.some(r => dist(r.loc, s.loc) <= NAVN_RADIUS)) continue;
      rader.push({ loc: s.loc, tekst: `${await navnFor(s.loc, innst)} (uten eget navn)` });
    }
    if (!rader.length) {
      await melding("Ingen steder ennå", "Egne navn lages fra spørsmålene om reise via andre steder, fra dagsmenyen («Gi steder navn …») eller her når en periode er åpen.");
      return;
    }
    const a = new GAlert();
    a.title = "Stedsnavn";
    a.message = "Trykk på et sted for å endre navnet.";
    rader.forEach(r => a.addAction(r.tekst));
    const v = await sheetMedAvbryt(a, rader.length, "Ferdig");
    if (v < 0) return;
    await giNavn(rader[v].loc, innst);
  }
}

// ---------- Periodelagring: endringer (svar og manuelle tider) huskes per sted og periode ----------
const PERFIL = () => fm.joinPath(NOTATDIR(), "perioder.json");
let perioder = null;
let perSistLagret = "";
function lastPerioder() {
  if (perioder) return perioder;
  perioder = {};
  try {
    if (fm.fileExists(PERFIL())) {
      const o = JSON.parse(fm.readString(PERFIL()));
      if (o && typeof o === "object" && !Array.isArray(o)) perioder = o;
    }
  } catch (e) {}
  return perioder;
}
const perNøkkel = (sted, per) => `${sted}|${dagNøkkel(per.fra)}|${dagNøkkel(new Date(per.til.getTime() - 1))}`;
function hentPeriode(sted, per) {
  const e = lastPerioder()[perNøkkel(sted, per)];
  if (!e) return null;
  const manuell = {};
  Object.keys(e.manuell || {}).forEach(k => {
    const m = e.manuell[k] || {};
    const x = {};
    if (m.start) x.start = new Date(m.start);
    if (m.slutt) x.slutt = new Date(m.slutt);
    if (m.lunsj !== undefined && m.lunsj !== null) x.lunsj = m.lunsj;
    if (m.hopp) x.hopp = true;
    if (Object.keys(x).length) manuell[k] = x;
  });
  return { manuell, svar: e.svar || {}, lagret: e.lagret };
}
// Lagrer bare når noe er endret (eller force = ny åpning, for «sist brukt»)
function lagrePeriode(sted, per, manuell, svar, force) {
  if (LÅST_MODUS) return;
  const m = {};
  Object.keys(manuell).forEach(k => {
    const x = manuell[k];
    if (x && (x.start || x.slutt || (x.lunsj !== undefined && x.lunsj !== null) || x.hopp)) m[k] = x;
  });
  const innhold = JSON.stringify({ manuell: m, svar });
  const nøk = perNøkkel(sted, per);
  if (!force && innhold === perSistLagret) return;
  perSistLagret = innhold;
  const l = lastPerioder();
  l[nøk] = { manuell: m, svar, lagret: new Date().toISOString() };
  try {
    if (!fm.fileExists(NOTATDIR())) fm.createDirectory(NOTATDIR(), true);
    fm.writeString(PERFIL(), JSON.stringify(l));
  } catch (e) {
    dbg("kunne ikke lagre perioder.json: " + (e && e.message ? e.message : e));
  }
}
// ==== STEDSNAVN OG PERIODELAGRING SLUTT


// ==== LOGG OG SIKKERHETSKOPI START
// Innsendingslogg: hvilke perioder som er sendt inn, lagret lokalt i timereg/logg.json
const LOGGFIL = () => fm.joinPath(NOTATDIR(), "logg.json");
let logg = null;
function lastLogg() {
  if (logg) return logg;
  logg = [];
  try {
    if (fm.fileExists(LOGGFIL())) logg = JSON.parse(fm.readString(LOGGFIL()));
    if (!Array.isArray(logg)) logg = [];
  } catch (e) {
    logg = [];
  }
  return logg;
}
function lagreLogg() {
  if (!fm.fileExists(NOTATDIR())) fm.createDirectory(NOTATDIR(), true);
  fm.writeString(LOGGFIL(), JSON.stringify(logg));
}
// «2026-11-28» -> «28.11.26»
const kortDato = k => `${k.slice(8, 10)}.${k.slice(5, 7)}.${k.slice(2, 4)}`;
const TYPETEKST = { pdfAg: "PDF til arbeidsgiver", xlsx: "regneark", rapportAg: "dagsrapport", manuell: "markert manuelt" };

function leggILogg(sted, fra, til, type) {
  const iDag = dagNøkkel(new Date());
  const l = lastLogg();
  if (l.some(e => e.sted === sted && e.fra === fra && e.til === til && e.sendt === iDag && e.type === type)) return;
  l.push({ sted, fra, til, sendt: iDag, type });
  lagreLogg();
}
const periodeNøkler = per => ({ fra: dagNøkkel(per.fra), til: dagNøkkel(new Date(per.til.getTime() - 1)) });
const overlappende = (sted, fra, til) => lastLogg().filter(e => e.sted === sted && e.fra <= til && e.til >= fra);

// Etter eksport: spør om den ble sendt, og logg i så fall
async function spørSendt(sted, per, type, etter) {
  const a = new GAlert();
  a.title = "Sendt til arbeidsgiver?";
  a.message = `Logger perioden så jeg kan varsle deg hvis du registrerer den på nytt.`;
  a.addAction("Ja, sendt i dag");
  a.addAction("Nei, bare lagret");
  if ((await a.present()) === 0) {
    const n = periodeNøkler(per);
    leggILogg(sted, n.fra, n.til, type);
    if (etter) await etter();
  }
}

// Før registrering: varsler hvis perioden (helt eller delvis) allerede er sendt inn. true = fortsett.
async function sjekkLogg(sted, per) {
  const n = periodeNøkler(per);
  for (;;) {
    const tr = overlappende(sted, n.fra, n.til);
    if (!tr.length) return true;
    const linjer = [...new Set(tr.slice(-6).map(e =>
      e.fra === n.fra && e.til === n.til
        ? `Perioden ${kortDato(e.fra)}–${kortDato(e.til)} er allerede sendt inn ${kortDato(e.sendt)}.`
        : `Overlapper perioden ${kortDato(e.fra)}–${kortDato(e.til)}, sendt inn ${kortDato(e.sendt)}.`
    ))].slice(0, 3);
    const a = new GAlert();
    a.title = "Allerede sendt inn";
    a.message = `${linjer.join("\n")}\n\nVil du fortsatt registrere denne perioden?`;
    a.addAction("Ja, fortsett");
    a.addAction("Se logg");
    a.addCancelAction("Avbryt");
    const v = await a.present();
    if (v === 0) return true;
    if (v === 1) await visLogg(sted, per);
    else return false;
  }
}

async function visLogg(sted, per, låsFn) {
  for (;;) {
    const l = lastLogg()
      .map((e, i) => ({ e, i }))
      .sort((a, b) => (a.e.sendt < b.e.sendt ? 1 : -1))
      .slice(0, 20);
    const a = new GAlert();
    a.title = "Innsendingslogg";
    a.message = l.length ? "Trykk på en oppføring for å låse opp eller slette den." : "Ingenting er logget ennå.";
    l.forEach(x => a.addAction(`${hentLås(x.e.sted, x.e.fra, x.e.til) ? "🔒 " : ""}${kortDato(x.e.sendt)} · ${x.e.sted} · ${kortDato(x.e.fra)}–${kortDato(x.e.til)} (${TYPETEKST[x.e.type] || x.e.type})`));
    if (per) a.addAction("Marker gjeldende periode som sendt");
    const v = await sheetMedAvbryt(a, l.length + (per ? 1 : 0), "Lukk");
    if (v < 0) return;
    if (v < l.length) {
      const b = new GAlert();
      b.title = "Oppføring";
      b.message = `${l[v].e.sted}, ${kortDato(l[v].e.fra)}–${kortDato(l[v].e.til)}`;
      const lk = hentLås(l[v].e.sted, l[v].e.fra, l[v].e.til);
      if (lk) b.addAction("Lås opp perioden");
      b.addDestructiveAction("Slett fra logg");
      b.addCancelAction("Behold");
      const bv = await b.present();
      if (lk && bv === 0) await bekreftLåsOpp(lk);
      else if (bv === (lk ? 1 : 0)) {
        lastLogg().splice(l[v].i, 1);
        lagreLogg();
      }
    } else {
      const n = periodeNøkler(per);
      leggILogg(sted, n.fra, n.til, "manuell");
      if (låsFn) await låsFn();
    }
  }
}

// Sikkerhetskopi av innstillinger, logg og notater (bilder tas ikke med)
async function sikkerhetskopiMeny(innst) {
  const a = new GAlert();
  a.title = "Sikkerhetskopi";
  a.message = "Filkopien inneholder innstillinger, innsendingslogg og notattekster (bilder tas ikke med). I tillegg lages det automatisk en kopi av alle datafilene én gang per dag, og de 5 siste beholdes i Data/Backup.";
  a.addAction("Lag sikkerhetskopi");
  a.addAction("Gjenopprett fra fil");
  a.addAction("Gjenopprett fra automatisk kopi …");
  const v = await sheetMedAvbryt(a, 3, "Tilbake");
  if (v === 0) {
    const data = Data.fromString(JSON.stringify({ versjon: 1, laget: new Date().toISOString(), innst, logg: lastLogg(), notater: lastNotater() }, null, 1));
    await DocumentPicker.exportData(data, `Timeregistrering sikkerhetskopi ${dagNøkkel(new Date())}.json`);
  } else if (v === 2) {
    await gjenopprettAuto();
  } else if (v === 1) {
    const [sti] = await DocumentPicker.open(["public.json"]);
    if (!sti) return;
    const k = JSON.parse(fm.readString(sti));
    if (!k || k.versjon !== 1) {
      await melding("Ukjent fil", "Dette ser ikke ut som en sikkerhetskopi fra denne appen.");
      return;
    }
    const b = new GAlert();
    b.title = "Gjenopprette?";
    b.message = "Innstillinger, logg og notater erstattes med innholdet i filen.";
    b.addDestructiveAction("Gjenopprett");
    b.addCancelAction("Avbryt");
    if ((await b.present()) !== 0) return;
    Object.keys(innst).forEach(x => delete innst[x]);
    Object.assign(innst, k.innst || {});
    lagreInnst(innst);
    logg = k.logg || [];
    lagreLogg();
    notater = k.notater || {};
    lagreNotater();
    await melding("Gjenopprettet", "Lukk og åpne oversikten på nytt for å se endringene.");
  }
}
// ==== LOGG OG SIKKERHETSKOPI SLUTT


// ==== MANUELL REGISTRERING, PROSJEKT OG STEMPLING START
// Lagres i Data/registrering.json: per dag { start, slutt, lunsj, linjer:[{p, b, min}] } og en prosjektliste.
let manuellData = null;
const MANFIL = () => fm.joinPath(NOTATDIR(), "registrering.json");
function lastMan() {
  if (manuellData) return manuellData;
  manLesFeil = null;
  manuellData = { dager: {}, prosjekter: [], aktiv: null, siste: null };
  try {
    if (fm.fileExists(MANFIL())) {
      const o = JSON.parse(fm.readString(MANFIL()));
      if (o && typeof o === "object" && !Array.isArray(o)) {
        if (o.dager && typeof o.dager === "object") manuellData.dager = o.dager;
        if (Array.isArray(o.prosjekter)) manuellData.prosjekter = o.prosjekter;
        if (o.aktiv && typeof o.aktiv === "object") manuellData.aktiv = o.aktiv;
        if (o.siste && typeof o.siste === "object") manuellData.siste = o.siste;
      }
    }
  } catch (e) {
    manLesFeil = String(e && e.message ? e.message : e);
    dbg("registrering.json kunne ikke leses: " + manLesFeil);
  }
  return manuellData;
}
let manLesFeil = null;
function lagreMan() {
  if (LÅST_MODUS) return;
  if (manLesFeil) throw new Error("Kunne ikke lese registrering.json (" + manLesFeil + "). Lagrer ikke, for å unngå å overskrive tidligere registreringer.");
  if (!fm.fileExists(NOTATDIR())) fm.createDirectory(NOTATDIR(), true);
  fm.writeString(MANFIL(), JSON.stringify(manuellData));
  synkSkitten = true;
}
// Leser filen på nytt fra disk og sjekker at feltet faktisk er lagret
function lagretOk(sted, nøk, felt, verdi) {
  try {
    const o = JSON.parse(fm.readString(MANFIL()));
    const r = o.dager[regNøkkel(sted, nøk)];
    return !!r && r[felt] === verdi;
  } catch (e) {
    return false;
  }
}
const lagringsSted = () => (DATAMAPPE ? "Data-mappen i den faste mappen" : "lokal Scriptable-mappe (fast mappe ikke funnet)");
const regNøkkel = (sted, nøk) => `${sted}|${nøk}`;
function hentReg(sted, nøk) {
  const r = lastMan().dager[regNøkkel(sted, nøk)] || {};
  return {
    start: r.start || "",
    slutt: r.slutt || "",
    lunsj: r.lunsj === undefined ? null : r.lunsj,
    lunsjFra: r.lunsjFra || "",
    linjer: Array.isArray(r.linjer) ? r.linjer : [],
    tl: r.tl || null,
  };
}
function settReg(sted, nøk, r) {
  const tom = !r.start && !r.slutt && (r.lunsj === null || r.lunsj === undefined) && !(r.linjer && r.linjer.length);
  const k = regNøkkel(sted, nøk);
  const gml = lastMan().dager[k];
  const tl = r.tl !== undefined ? r.tl : gml && gml.tl;
  if (tom) delete lastMan().dager[k];
  else {
    lastMan().dager[k] = { start: r.start || "", slutt: r.slutt || "", lunsj: r.lunsj === null ? undefined : r.lunsj, linjer: r.linjer || [] };
    if (tl) lastMan().dager[k].tl = tl;
    if (r.lunsjFra) lastMan().dager[k].lunsjFra = r.lunsjFra;
  }
  lagreMan();
}
const tilMin = s => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || ""));
  const t = m ? +m[1] * 60 + +m[2] : null;
  return t !== null && t < 1440 ? t : null;
};
const fmtMin = m => `${Math.floor(m / 60)}:${p(Math.round(m % 60))}`;
const datoFraNøkkel = k => new Date(+k.slice(0, 4), +k.slice(5, 7) - 1, +k.slice(8, 10));
function regTilMan(reg, dato) {
  const o = {};
  const mk = s => {
    const t = tilMin(s);
    return t === null ? null : new Date(dato.getFullYear(), dato.getMonth(), dato.getDate(), 0, t);
  };
  if (reg.start && mk(reg.start)) o.start = mk(reg.start);
  if (reg.slutt && mk(reg.slutt)) o.slutt = mk(reg.slutt);
  if (reg.lunsj !== null && reg.lunsj !== undefined) o.lunsj = reg.lunsj;
  return o;
}
// «3:30», «3,5», «3t30», «3t», «90m» -> minutter
function parseTimer(s) {
  s = String(s || "").trim().toLowerCase().replace(/\s+/g, "");
  let m;
  if ((m = /^(\d+):(\d{1,2})$/.exec(s))) return +m[1] * 60 + +m[2];
  if ((m = /^(\d+)t(\d{1,2})?$/.exec(s))) return +m[1] * 60 + (m[2] ? +m[2] : 0);
  if ((m = /^(\d+)m(in)?$/.exec(s))) return +m[1];
  if ((m = /^(\d+(?:[.,]\d+)?)$/.exec(s))) return Math.round(parseFloat(m[1].replace(",", ".")) * 60);
  return null;
}
function prosjektListe(medFerdige = true) {
  return lastMan()
    .prosjekter.filter(x => medFerdige || !x.ferdig)
    .sort((a, b) => ((a.sist || "") < (b.sist || "") ? 1 : -1))
    .map(x => x.navn);
}
// Registrerer at prosjekt (og underkategori) er brukt: huskes i listene og som «samme som sist»
function noterProsjekt(navn, under) {
  const m = lastMan();
  let x = m.prosjekter.find(y => y.navn === navn);
  if (!x) {
    x = { navn };
    m.prosjekter.push(x);
  }
  x.sist = dagNøkkel(new Date());
  if (under) {
    if (!Array.isArray(x.under)) x.under = [];
    if (!x.under.includes(under)) x.under.push(under);
  }
  m.siste = { p: navn, u: under || "" };
  lagreMan();
}
const puTekst = l => `${l.p}${l.u ? " › " + l.u : ""}`;
const linjeTekst = l => `${puTekst(l)} · ${tidTekst(l.min)}${l.b ? " · " + l.b : ""}${l.just ? ` (justert av ${l.just.av || "sjef"}, var ${tidTekst(l.just.var)})` : ""}${l.fraSjef ? " (lagt til av " + (l.fraSjef === true ? "sjef" : l.fraSjef) + ")" : ""}`;

// Manuell registrering for en dag (start/slutt hver for seg, lunsj). rå = dagens tidslinjedata (eller null).
async function manuellDialog(sted, d, rå) {
  for (;;) {
    const reg = hentReg(sted, d.nøkkel);
    const tl = rå && !rå.manuellDag ? `${hm(rå.blokker[0].s)}–${hmUt(rå.blokker[rå.blokker.length - 1].e, rå.dato)}` : "ingen data";
    const a = new GAlert();
    a.title = `Manuell registrering – ${UKEDAG[d.dato.getDay()]} ${dmy(d.dato)}`;
    a.message = `Tidslinje: ${tl}\nStart: ${reg.start || "fra tidslinje"}\nSlutt: ${reg.slutt || "fra tidslinje"}\nLunsj: ${reg.lunsj === null ? "standard" : reg.lunsj + " min"}`;
    ["Sett start", "Sett slutt", "Sett lunsj", "Bruk tidslinjens start", "Bruk tidslinjens slutt", "Bruk standard lunsj", "Fjern all manuell registrering"].forEach(x => a.addAction(x));
    const v = await sheetMedAvbryt(a, 7, "Ferdig");
    if (v < 0) return;
    if (v === 0 || v === 1) {
      const start = tilMin(v === 0 ? reg.start : reg.slutt);
      const init = new Date(d.dato.getFullYear(), d.dato.getMonth(), d.dato.getDate(), 0, start !== null ? start : v === 0 ? 7 * 60 : 16 * 60);
      const t = await velgKlokke(init);
      if (t) reg[v === 0 ? "start" : "slutt"] = hm(t);
    } else if (v === 2) {
      const l = await velgLunsj(reg.lunsj === null ? 30 : reg.lunsj);
      if (l !== null) reg.lunsj = l;
    } else if (v === 3) reg.start = "";
    else if (v === 4) reg.slutt = "";
    else if (v === 5) reg.lunsj = null;
    else if (v === 6) {
      reg.start = "";
      reg.slutt = "";
      reg.lunsj = null;
    }
    settReg(sted, d.nøkkel, reg);
  }
}

// Underkategori for et prosjekt. undefined = avbrutt, "" = ingen.
async function velgUnder(p) {
  const x = lastMan().prosjekter.find(y => y.navn === p);
  const liste = x && Array.isArray(x.under) ? x.under.slice() : [];
  const a = new GAlert();
  a.title = `${p}: underkategori`;
  a.message = "F.eks. Lage maler, Klippe til, Sy, Trekking";
  liste.forEach(n => a.addAction(n));
  a.addAction("Ny underkategori …");
  a.addAction("Ingen underkategori");
  const v = await sheetMedAvbryt(a, liste.length + 2, "Lukk");
  if (v < 0) return undefined;
  if (v < liste.length) return liste[v];
  if (v === liste.length) {
    const t = new GAlert();
    t.title = "Ny underkategori";
    t.addTextField("f.eks. Klippe til", "");
    t.addAction("Lagre");
    t.addCancelAction("Avbryt");
    if ((await t.present()) < 0) return undefined;
    return t.textFieldValue(0).trim();
  }
  return "";
}

// Prosjekt + underkategori. undefined = avbrutt, null = uten prosjekt (bare hvis medHopp), ellers {p, u}
async function velgPU(medHopp) {
  const m = lastMan();
  const aktive = prosjektListe(false);
  const a = new GAlert();
  a.title = "Hvilket prosjekt?";
  const valg = [];
  if (m.siste && m.siste.p) {
    a.addAction(`Samme som sist: ${puTekst(m.siste)}`);
    valg.push({ t: "siste" });
  }
  aktive.forEach(n => {
    a.addAction(n);
    valg.push({ t: "p", n });
  });
  a.addAction("Nytt prosjekt …");
  valg.push({ t: "ny" });
  if (medHopp) {
    a.addAction("Uten prosjekt");
    valg.push({ t: "hopp" });
  }
  const v = await sheetMedAvbryt(a, valg.length, "Avbryt");
  if (v < 0) return undefined;
  const x = valg[v];
  if (x.t === "siste") return { p: m.siste.p, u: m.siste.u || "" };
  if (x.t === "hopp") return null;
  let p = x.n;
  if (x.t === "ny") {
    const t = new GAlert();
    t.title = "Nytt prosjekt";
    t.addTextField("f.eks. Kulturhuset", "");
    t.addAction("Lagre");
    t.addCancelAction("Avbryt");
    if ((await t.present()) < 0) return undefined;
    p = t.textFieldValue(0).trim();
    if (!p) return undefined;
    if (!(await bekreftNyttNavn(p))) return undefined;
  }
  const u = await velgUnder(p);
  if (u === undefined) return undefined;
  return { p, u };
}

// Prosjektlinje: prosjekt, underkategori, timer og beskrivelse
async function redigerLinje(linje, igjenMin) {
  let pu = linje ? { p: linje.p, u: linje.u || "" } : null;
  if (linje) {
    const a = new GAlert();
    a.title = "Endre linje";
    a.message = linjeTekst(linje);
    a.addAction("Timer og beskrivelse");
    a.addAction("Prosjekt og underkategori");
    const v = await sheetMedAvbryt(a, 2, "Avbryt");
    if (v < 0) return null;
    if (v === 1) {
      const nytt = await velgPU(false);
      if (!nytt) return null;
      pu = nytt;
    }
  } else {
    pu = await velgPU(false);
    if (!pu) return null;
  }
  let b0 = linje ? linje.b : "";
  let min0 = linje ? linje.min : igjenMin > 0 ? igjenMin : 0;
  for (;;) {
    const t = new GAlert();
    t.title = puTekst(pu);
    t.message = "Timer: 3:30, 3,5 eller 3t30";
    t.addTextField("Timer", min0 ? fmtMin(min0) : "");
    t.addTextField("Beskrivelse, f.eks. sy trekk", b0);
    t.addAction("Lagre");
    t.addCancelAction("Avbryt");
    if ((await t.present()) < 0) return null;
    const min = parseTimer(t.textFieldValue(0));
    b0 = t.textFieldValue(1).trim();
    if (min === null || min <= 0) {
      await melding("Ugyldig tid", "Skriv timer som 3:30, 3,5 eller 3t30.");
      continue;
    }
    return { p: pu.p, u: pu.u, b: b0, min };
  }
}

// Rapport for dagen: prosjekttimer, notat og bilder
async function rapportDialog(sted, d) {
  for (;;) {
    const reg = hentReg(sted, d.nøkkel);
    const total = Math.round(d.timerMs / MIN);
    const fordelt = reg.linjer.reduce((s, l) => s + l.min, 0);
    const n = hentNotat(sted, d.nøkkel);
    const a = new GAlert();
    a.title = `Rapport – ${UKEDAG[d.dato.getDay()]} ${dmy(d.dato)}`;
    a.message = `Timer: ${tidTekst(total)} · fordelt ${tidTekst(fordelt)} · ikke fordelt ${tidTekst(Math.max(0, total - fordelt))}${fordelt > total ? "\nOBS: mer enn dagens timer er fordelt" : ""}\n${reg.linjer.map(l => "• " + linjeTekst(l)).join("\n")}\n${n.bilder.length} bilde${n.bilder.length === 1 ? "" : "r"}${n.tekst ? " · notat lagt inn" : ""}`;
    a.addAction("Legg til prosjekttid");
    a.addAction("Notat og bilder");
    reg.linjer.forEach(l => a.addAction(`Endre: ${puTekst(l)} · ${tidTekst(l.min)}`));
    const v = await sheetMedAvbryt(a, 2 + reg.linjer.length, "Ferdig");
    if (v < 0) return;
    if (v === 0) {
      const l = await redigerLinje(null, total - fordelt);
      if (l) {
        reg.linjer.push(l);
        noterProsjekt(l.p, l.u);
        settReg(sted, d.nøkkel, reg);
      }
    } else if (v === 1) {
      await redigerNotat(sted, d);
    } else {
      const i = v - 2;
      const b = new GAlert();
      b.title = linjeTekst(reg.linjer[i]);
      b.addAction("Endre");
      b.addAction("Slett");
      const w = await sheetMedAvbryt(b, 2, "Lukk");
      if (w === 0) {
        const l = await redigerLinje(reg.linjer[i], 0);
        if (l) {
          reg.linjer[i] = l;
          noterProsjekt(l.p, l.u);
          settReg(sted, d.nøkkel, reg);
        }
      } else if (w === 1) {
        reg.linjer.splice(i, 1);
        settReg(sted, d.nøkkel, reg);
      }
    }
  }
}

// ---------- Stempling, «I dag» og prosjektrapport ----------
const klTilDato = (nå, kl) => new Date(nå.getFullYear(), nå.getMonth(), nå.getDate(), Math.floor(kl / 60), kl % 60);

// Spør «Stemple inn 08:15?» med mulighet for annet klokkeslett. Returnerer Date eller null.
async function velgTid(tittel, nå, spør, ønsket, type) {
  if (ønsket !== undefined && ønsket !== null && tilMin(ønsket) !== null) return klTilDato(nå, tilMin(ønsket));
  if (spør === false) return nå;
  const a = new GAlert();
  a.title = tittel;
  a.message = `Klokka er ${hm(nå)}`;
  a.addAction(`Ja, ${hm(nå)}`);
  // Ved innstempling: utsatt start (kaffe først) eller start som allerede har skjedd (jobben begynte før ankomst)
  const forslag = type === "inn" ? [["Om 15 min (kaffe først)", 15], ["15 min siden", -15], ["30 min siden", -30], ["1 time siden", -60]] : [];
  forslag.forEach(f => a.addAction(`${f[0]} – ${hm(new Date(+nå + f[1] * MIN))}`));
  a.addAction("Annet klokkeslett …");
  const v = await sheetMedAvbryt(a, 2 + forslag.length, "Avbryt");
  if (v < 0) return null;
  if (v === 0) return nå;
  if (v <= forslag.length) return new Date(+nå + forslag[v - 1][1] * MIN);
  const t = await velgKlokke(nå);
  return t ? klTilDato(nå, t.getHours() * 60 + t.getMinutes()) : null;
}

// Avslutter pågående prosjektlinje ved tidspunkt t. Returnerer {linje, kappet} eller null.
function lukkAktiv(t) {
  const m = lastMan();
  const ak = m.aktiv;
  if (!ak) return null;
  const fra = new Date(ak.fra);
  let slutt = +t;
  let kappet = false;
  const dagslutt = +new Date(fra.getFullYear(), fra.getMonth(), fra.getDate() + 1);
  if (slutt > dagslutt) {
    slutt = dagslutt;
    kappet = true;
  }
  const min = Math.round((slutt - +fra) / MIN);
  m.aktiv = null;
  let linje = null;
  if (min >= 1) {
    const reg = hentReg(ak.sted, ak.nøk);
    linje = { p: ak.p, u: ak.u || "", b: "", min };
    if (!kappet && dagNøkkel(fra) === dagNøkkel(new Date(slutt))) {
      linje.fra = hm(fra);
      linje.til = hm(new Date(slutt));
    } else if (kappet) {
      linje.fra = hm(fra);
      linje.til = "23:59";
    }
    reg.linjer.push(linje);
    settReg(ak.sted, ak.nøk, reg);
    noterProsjekt(ak.p, ak.u);
  } else lagreMan();
  return { linje, kappet, dato: fra };
}
function startAktiv(sted, t, pu) {
  const m = lastMan();
  m.aktiv = { sted, nøk: dagNøkkel(t), p: pu.p, u: pu.u || "", fra: +t };
  noterProsjekt(pu.p, pu.u);
}
const lukketTekst = r => (r && r.linje ? `\n${puTekst(r.linje)}: ${tidTekst(r.linje.min)} lagt til${r.kappet ? ` (avsluttet kl. 24:00 ${dmy(r.dato)} – sjekk tiden)` : ""}` : "");

// o: { spør, tid, prosjekt } – prosjekt: undefined = spør, null = uten, {p,u}
async function stempleInn(sted, o = {}) {
  const nå = new Date();
  const nøk = dagNøkkel(nå);
  const t = await velgTid(`Stemple inn – ${sted}?`, nå, o.spør, o.tid, "inn");
  if (!t) {
    await melding("Ikke stemplet", "Du avbrøt, så ingenting er lagret.");
    return false;
  }
  try {
    return await stempleInn2(sted, o, nå, nøk, t);
  } catch (e) {
    dbg("stempling inn feilet: " + (e && e.message ? e.message : e));
    await melding("Kunne ikke lagre", String(e && e.message ? e.message : e));
    return false;
  }
}
async function stempleInn2(sted, o, nå, nøk, t) {
  const reg = hentReg(sted, nøk);
  if (reg.start && reg.start !== hm(t)) {
    const a = new GAlert();
    a.title = "Start er allerede satt";
    a.message = `Start i dag er ${reg.start}. Overskrive med ${hm(t)}?`;
    a.addAction("Overskriv");
    a.addAction("Behold " + reg.start);
    const v = await sheetMedAvbryt(a, 2, "Avbryt");
    if (v < 0) return false;
    if (v === 0) reg.start = hm(t);
  } else reg.start = hm(t);
  if (reg.slutt && tilMin(reg.slutt) <= tilMin(reg.start)) reg.slutt = "";
  settReg(sted, nøk, reg);
  let pu = o.prosjekt;
  if (pu === undefined) pu = await velgPU(true);
  let r = null;
  if (pu) {
    r = lukkAktiv(t);
    startAktiv(sted, t, pu);
  }
  const ok = lagretOk(sted, nøk, "start", reg.start);
  dbg(`inn: sted=${sted} dag=${nøk} start=${reg.start} lagret=${ok} mappe=${NOTATDIR()}`);
  await melding(ok ? "Stemplet inn" : "OBS: kunne ikke bekrefte lagring", `${sted}: ${reg.start}, ${UKEDAG[nå.getDay()]} ${dmy(nå)}${pu ? "\nProsjekt: " + puTekst(pu) : ""}${lukketTekst(r)}\n\nLagret i: ${lagringsSted()}`);
  return ok;
}
async function stempleUt(sted, o = {}) {
  const nå = new Date();
  const nøk = dagNøkkel(nå);
  const t = await velgTid(`Stemple ut – ${sted}?`, nå, o.spør, o.tid);
  if (!t) {
    await melding("Ikke stemplet", "Du avbrøt, så ingenting er lagret.");
    return false;
  }
  try {
    return await stempleUt2(sted, nå, nøk, t);
  } catch (e) {
    dbg("stempling ut feilet: " + (e && e.message ? e.message : e));
    await melding("Kunne ikke lagre", String(e && e.message ? e.message : e));
    return false;
  }
}
async function stempleUt2(sted, nå, nøk, t) {
  const r = lukkAktiv(t);
  const reg = hentReg(sted, nøk);
  reg.slutt = hm(t);
  settReg(sted, nøk, reg);
  const ok = lagretOk(sted, nøk, "slutt", reg.slutt);
  dbg(`ut: sted=${sted} dag=${nøk} start=${reg.start || "(mangler)"} slutt=${reg.slutt} lagret=${ok} mappe=${NOTATDIR()}`);
  await melding(
    ok ? "Stemplet ut" : "OBS: kunne ikke bekrefte lagring",
    `${sted}: ${reg.start ? reg.start + "–" : "slutt "}${reg.slutt}, ${UKEDAG[nå.getDay()]} ${dmy(nå)}${reg.start ? "" : "\nFant ingen innstempling for i dag på «" + sted + "». Sett start under Registrering → Andre dager."}${lukketTekst(r)}\n\nLagret i: ${lagringsSted()}`
  );
  return ok;
}
async function byttProsjekt(sted, o = {}) {
  const nå = new Date();
  const nøk = dagNøkkel(nå);
  let pu = o.prosjekt;
  if (pu === undefined) pu = await velgPU(true);
  if (pu === undefined) return false;
  const t = await velgTid(pu ? `Starte ${puTekst(pu)}?` : "Avslutte prosjektet?", nå, o.spør, o.tid);
  if (!t) return false;
  const r = lukkAktiv(t);
  const reg = hentReg(sted, nøk);
  let ekstra = "";
  if (!reg.start) {
    reg.start = hm(t);
    settReg(sted, nøk, reg);
    ekstra = `\nStart i dag satt til ${reg.start}.`;
  }
  if (pu) startAktiv(sted, t, pu);
  if (!o.stille) await melding(pu ? "Prosjekt startet" : "Prosjekt avsluttet", `${pu ? puTekst(pu) + " fra " + hm(t) : hm(t)}${lukketTekst(r)}${ekstra}`);
  return true;
}

// Hvilket sted gjelder registreringen? Navn lagres som sisteJobb.
async function finnSted(innst, ønsket) {
  const navn = innst.steder.map(x => x.navn);
  if (ønsket) {
    innst.sisteJobb = ønsket;
    lagreInnst(innst);
    return ønsket;
  }
  if (innst.sisteJobb) return innst.sisteJobb;
  if (navn.length === 1) return navn[0];
  if (navn.length > 1) {
    const a = new GAlert();
    a.title = "Hvilket arbeidssted?";
    navn.forEach(n => a.addAction(n));
    const v = await sheetMedAvbryt(a, navn.length, "Avbryt");
    if (v < 0) return null;
    innst.sisteJobb = navn[v];
    lagreInnst(innst);
    return navn[v];
  }
  const t = new GAlert();
  t.title = "Navn på arbeidsstedet";
  t.message = "Brukes ved registrering. Bruk samme navn når du senere velger sted fra tidslinjen.";
  t.addTextField("f.eks. Tromsø Møbelstopp", "");
  t.addAction("Lagre");
  t.addCancelAction("Avbryt");
  if ((await t.present()) < 0) return null;
  const n = t.textFieldValue(0).trim();
  if (!n) return null;
  innst.sisteJobb = n;
  lagreInnst(innst);
  return n;
}

// Stub-dag for registrering uten tidslinjedata
function dagStub(sted, nøk) {
  const reg = hentReg(sted, nøk);
  const a = tilMin(reg.start);
  const b = tilMin(reg.slutt);
  const ms = a !== null && b !== null && b > a ? (b - a - (reg.lunsj || 0)) * MIN : 0;
  return { nøkkel: nøk, dato: datoFraNøkkel(nøk), timerMs: ms };
}

// Andre dager: velg dato, så manuell registrering / rapport
async function andreDager(sted) {
  const dp = new DatePicker();
  dp.initialDate = new Date();
  let valgt = null;
  try {
    valgt = await dp.pickDate();
  } catch (e) {}
  if (!valgt) return;
  await dagMeny(sted, dagNøkkel(valgt));
}
// Sletter alt som er registrert for dagen: tider, prosjektlinjer, notat og bilder. Returnerer true hvis slettet.
async function slettDag(sted, nøk, iTidslinje) {
  const reg = hentReg(sted, nøk);
  const n = hentNotat(sted, nøk);
  const ak = lastMan().aktiv;
  const deler = [];
  if (reg.start || reg.slutt || reg.lunsj !== null) deler.push("manuelle tider");
  if (reg.linjer.length) deler.push(`${reg.linjer.length} prosjektlinje${reg.linjer.length === 1 ? "" : "r"}`);
  if (n.tekst || n.felles || n.pnotater.length) deler.push("notat");
  if (n.bilder.length) deler.push(`${n.bilder.length} bilde${n.bilder.length === 1 ? "" : "r"}`);
  if (ak && ak.sted === sted && ak.nøk === nøk) deler.push("pågående prosjekt");
  const a = new GAlert();
  a.title = `Slette ${dmy(datoFraNøkkel(nøk))}?`;
  a.message =
    (deler.length ? `Dette fjernes: ${deler.join(", ")}.` : "Det er ingenting manuelt registrert denne dagen.") +
    (iTidslinje ? "\nDagen finnes i tidslinjen, som ikke kan endres. Den tas ut av timelisten i stedet." : "") +
    "\nDette kan ikke angres.";
  a.addDestructiveAction("Slett dag");
  a.addAction("Avbryt");
  a.addCancelAction("Tilbake");
  if ((await visSheet(a)) !== 0) return false;
  while (hentNotat(sted, nøk).bilder.length) fjernBilde(sted, nøk, 0);
  settNotat(sted, nøk, { tekst: "", bilder: [] });
  settReg(sted, nøk, { start: "", slutt: "", lunsj: null, linjer: [] });
  if (ak && ak.sted === sted && ak.nøk === nøk) {
    lastMan().aktiv = null;
    lagreMan();
  }
  dbg(`dag slettet: ${sted} ${nøk}`);
  return true;
}
// Nytt: én samlet dagsside i stedet for menyer
async function dagMeny(sted, nøk) {
  await dagsside(sted, nøk, null, null);
}
async function dagMenyGammel(sted, nøk) {
  for (;;) {
    const d = dagStub(sted, nøk);
    const reg = hentReg(sted, nøk);
    const a = new GAlert();
    a.title = `${UKEDAG[d.dato.getDay()]} ${dmy(d.dato)}`;
    a.message = `Start ${reg.start || "–"} · Slutt ${reg.slutt || "–"} · ${reg.linjer.length} prosjektlinje${reg.linjer.length === 1 ? "" : "r"}`;
    a.addAction("Start, slutt og lunsj");
    a.addAction("Prosjekt, notat og bilder");
    a.addDestructiveAction("Slett dag …");
    const v = await sheetMedAvbryt(a, 3, "Ferdig");
    if (v < 0) return;
    if (v === 0) await manuellDialog(sted, d, null);
    else if (v === 1) await rapportDialog(sted, dagStub(sted, nøk));
    else if (await slettDag(sted, nøk, false)) return;
  }
}

// Gir et prosjekt nytt navn overalt: timelinjer, prosjektliste, aktivt/siste, notater, bilder, ordrer og lagrede forslag.
// Låste (innsendte) perioder er egne kopier og røres ikke. Synk sender det nye navnet til sjefens side.
function byttProsjektNavn(gammel, ny) {
  const r = { gammel, linjer: 0, notater: 0, bilder: 0, ordrer: 0 };
  const m = lastMan();
  Object.keys(m.dager).forEach(k =>
    (m.dager[k].linjer || []).forEach(li => {
      if (li.p === gammel) {
        li.p = ny;
        r.linjer++;
      }
    })
  );
  m.prosjekter.forEach(x => {
    if (x.navn === gammel) x.navn = ny;
  });
  if (m.aktiv && m.aktiv.p === gammel) m.aktiv.p = ny;
  if (m.siste && m.siste.p === gammel) m.siste.p = ny;
  lagreMan();
  const n = lastNotater();
  Object.keys(n).forEach(k => {
    (n[k].bilder || []).forEach(b => {
      if (b && b.p === gammel) {
        b.p = ny;
        r.bilder++;
      }
    });
    (n[k].pnotater || []).forEach(t => {
      if (t && t.p === gammel) {
        t.p = ny;
        r.notater++;
      }
    });
  });
  lagreNotater();
  const o = lastOrdrer();
  o.ordrer.forEach(x => {
    if (x.prosjekt === gammel) {
      x.prosjekt = ny;
      x.endret = Date.now();
      r.ordrer++;
    }
  });
  if (r.ordrer) lagreOrdreFil();
  const sd = lastSynk();
  (sd.forslag || []).forEach(f => {
    if (f && f.p === gammel) f.p = ny;
  });
  (sd.notater || []).forEach(f => {
    if (f && f.p === gammel) f.p = ny;
  });
  lagreSynkData();
  dbg(`prosjekt «${gammel}» → «${ny}»: ${r.linjer} linjer, ${r.notater} notater, ${r.bilder} bilder, ${r.ordrer} ordre`);
  return r;
}

// Prosjekter: ferdig/aktiv, referanse (kunde/nr), nytt navn
// ---------- Farger og tidslinje ----------
const PROSJEKT_FARGER = ["#3572a5", "#a02d5f", "#f0a03f", "#4a14c8", "#2e9d6b", "#d9534f", "#17a2b8", "#8e6bbf", "#b08800", "#5b6770"];
// Fast farge per prosjekt: første ubrukte i paletten, lagres på prosjektet
function prosjektFarge(navn) {
  const m = lastMan();
  const x = m.prosjekter.find(y => y.navn === navn);
  if (x && x.farge) return x.farge;
  const brukt = m.prosjekter.map(y => y.farge).filter(Boolean);
  let c = PROSJEKT_FARGER.find(f => !brukt.includes(f));
  if (!c) {
    let h = 0;
    for (const ch of String(navn)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    c = PROSJEKT_FARGER[h % PROSJEKT_FARGER.length];
  }
  if (x) {
    x.farge = c;
    lagreMan();
  }
  return c;
}
// Fra/til i minutter for hver linje: lagrede tider, ellers lagt etter hverandre fra dagens start (ca = utregnet)
function linjeTider(reg) {
  let c = tilMin(reg.start);
  if (c === null) c = 0;
  return reg.linjer.map(l => {
    const lf = tilMin(l.fra);
    const lt = tilMin(l.til);
    let f;
    let t;
    let ca;
    if (lf !== null && lt !== null && lt > lf) {
      f = lf;
      t = lt;
      ca = false;
    } else {
      f = c;
      t = c + l.min;
      ca = true;
    }
    c = t;
    return { f, t, ca };
  });
}
// Liten tidslinje (bare visning) for forsiden/prosjektmodus
function stripeHtml(sted, nøk) {
  const reg = hentReg(sted, nøk);
  const T = linjeTider(reg);
  const ak = lastMan().aktiv;
  const nå = new Date();
  const bokser = reg.linjer.map((l, i) => ({ p: l.p, u: l.u, f: T[i].f, t: T[i].t, ak: false }));
  if (ak && ak.nøk === nøk && ak.sted === sted) {
    const f = new Date(ak.fra).getHours() * 60 + new Date(ak.fra).getMinutes();
    const t = nå.getHours() * 60 + nå.getMinutes();
    if (t > f) bokser.push({ p: ak.p, u: ak.u, f, t, ak: true });
  }
  if (!bokser.length) return "";
  let lo = Math.min(...bokser.map(b => b.f));
  let hi = Math.max(...bokser.map(b => b.t));
  lo = Math.max(0, Math.floor((lo - 15) / 60) * 60);
  hi = Math.min(1440, Math.ceil((hi + 15) / 60) * 60);
  if (hi - lo < 180) hi = Math.min(1440, lo + 180);
  const pst = v => (((v - lo) / (hi - lo)) * 100).toFixed(2);
  const navn = [];
  bokser.forEach(b => navn.includes(b.p) || navn.push(b.p));
  const hm2 = m => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  const boks = bokser
    .map(b => {
      const c = prosjektFarge(b.p);
      const bg = b.ak ? `repeating-linear-gradient(135deg,${c},${c} 6px,${c}99 6px,${c}99 12px)` : c;
      return `<div style="position:absolute;top:0;bottom:0;left:${pst(b.f)}%;width:${(((b.t - b.f) / (hi - lo)) * 100).toFixed(2)}%;background:${bg};border-radius:4px"></div>`;
    })
    .join("");
  const teiknf = navn.map(p => `<span style="display:inline-flex;align-items:center;gap:5px;margin-right:12px"><i style="display:inline-block;width:10px;height:10px;border-radius:2px;background:${prosjektFarge(p)}"></i>${esc(p)}</span>`).join("");
  return `<div data-act="dag" data-n="${esc(nøk)}" style="margin:12px 16px 0;cursor:pointer"><div style="position:relative;height:34px;background:rgba(128,128,128,.14);border-radius:8px;overflow:hidden">${boks}</div><div style="display:flex;justify-content:space-between;font-size:11px;opacity:.6;margin-top:3px"><span>${hm2(lo)}</span><span>${hm2(hi % 1440 === 0 && hi ? 1439 : hi)}</span></div><div style="font-size:12px;margin-top:6px;opacity:.85">${teiknf}</div></div>`;
}

// Første og siste dato (nøkler) med timer på prosjektet. Ferdigdato lagres på prosjektet når det merkes ferdig.
function prosjektDatoer(navn) {
  const m = lastMan();
  const meta = m.prosjekter.find(y => y.navn === navn) || {};
  let min = null;
  let max = null;
  Object.keys(m.dager).forEach(k => {
    if (!(m.dager[k].linjer || []).some(l => l.p === navn)) return;
    const n = k.slice(-10);
    if (!min || n < min) min = n;
    if (!max || n > max) max = n;
  });
  return { start: min, slutt: meta.slutt || max };
}
function periodeTekst(start, slutt) {
  if (!start && !slutt) return "";
  const a = start ? datoFraNøkkel(start) : null;
  const b = slutt ? datoFraNøkkel(slutt) : null;
  if (a && b && start === slutt) return dmy(a);
  if (a && b) {
    const d2 = n => `${String(n.getDate()).padStart(2, "0")}.${String(n.getMonth() + 1).padStart(2, "0")}`;
    return a.getFullYear() === b.getFullYear() ? `${d2(a)}–${dmy(b)}` : `${dmy(a)}–${dmy(b)}`;
  }
  return dmy(a || b);
}

// Lager PDF-rapport for et ferdig prosjekt og lagrer den i Rapporter uten dialoger. Returnerer mappene den havnet i.
async function autoProsjektPdf(navn, innst) {
  const m = lastMan();
  const steder = [];
  Object.keys(m.dager).forEach(k => {
    const s = k.slice(0, -11);
    if (!steder.includes(s) && (m.dager[k].linjer || []).some(l => l.p === navn)) steder.push(s);
  });
  const d0 = prosjektDatoer(navn);
  const mapper = [];
  for (const sted of steder) {
    const data = prosjektData(sted, "0000-01-01", "9999-12-31", navn);
    if (!data.length) continue;
    mapper.push(await prosjektPdfFraData(sted, innst, data, false, 0, null, true, periodeTekst(d0.start, d0.slutt)));
  }
  return mapper;
}

async function merkFerdig(navn, stille) {
  const innst = lastInnst();
  let tekst = "";
  if (lastMan().aktiv && lastMan().aktiv.p === navn) {
    lukkAktiv(new Date());
    tekst += "Pågående økt er avsluttet nå.\n\n";
  }
  const x = lastMan().prosjekter.find(y => y.navn === navn);
  if (!x) return;
  x.ferdig = true;
  x.slutt = dagNøkkel(new Date());
  lagreMan();
  try {
    const mapper = await autoProsjektPdf(navn, innst);
    tekst += mapper.length ? `PDF-rapport er lagret i Rapporter:\n${mapper[0]}` : "Ingen timer på prosjektet, så ingen rapport ble laget.";
  } catch (e) {
    tekst += `Rapporten kunne ikke lages automatisk (${e && e.message ? e.message : e}). Du kan lage den under «PDF-rapport» på prosjektet.`;
  }
  if (!stille) await melding(`${navn} er ferdig`, tekst.trim());
}

// Navnet finnes fra før som ferdig: gjenåpne, eller start nytt (det gamle får datoene i navnet). true = fortsett
async function bekreftNyttNavn(navn) {
  const x = lastMan().prosjekter.find(y => y.navn === navn);
  if (!x || !x.ferdig) return true;
  const d = prosjektDatoer(navn);
  const per = periodeTekst(d.start, d.slutt);
  const a = new GAlert();
  a.title = `«${navn}» er ferdig`;
  a.message = `${per ? "Registrert " + per + ". " : ""}Vil du åpne det igjen, eller starte et nytt prosjekt med samme navn?`;
  a.addAction("Åpne det igjen");
  a.addAction("Start nytt (det gamle får datoer i navnet)");
  const v = await sheetMedAvbryt(a, 2, "Avbryt");
  if (v < 0) return false;
  if (v === 0) {
    x.ferdig = false;
    delete x.slutt;
    lagreMan();
    return true;
  }
  nyttMedSammeNavn(navn);
  return true;
}
// Det ferdige prosjektet får datoene i navnet, og navnet er ledig til et nytt prosjekt
function nyttMedSammeNavn(navn) {
  const d = prosjektDatoer(navn);
  const per = periodeTekst(d.start, d.slutt);
  const base = per ? `${navn} (${per})` : `${navn} (ferdig)`;
  let n2 = base;
  let i = 2;
  while (lastMan().prosjekter.some(y => y.navn === n2)) n2 = `${base} ${i++}`;
  byttProsjektNavn(navn, n2);
  const m = lastMan();
  if (!m.prosjekter.some(y => y.navn === navn)) {
    m.prosjekter.push({ navn, sist: "", ref: "", under: [], fraSjef: true });
    lagreMan();
  }
}

async function prosjektValg(navn) {
  for (;;) {
    const x = lastMan().prosjekter.find(y => y.navn === navn);
    if (!x) return;
    const b = new GAlert();
    b.title = x.navn;
    const d = prosjektDatoer(x.navn);
    b.message = x.ferdig ? ["Ferdig", periodeTekst(d.start, d.slutt)].filter(Boolean).join(" · ") : `Aktivt${d.start ? " · fra " + dmy(datoFraNøkkel(d.start)) : ""}`;
    b.addAction(x.ferdig ? "Åpne igjen" : "Merk som ferdig (lager PDF)");
    b.addAction("PDF-rapport nå");
    b.addAction("Referanse (kunde/nr)");
    b.addAction("Nytt navn");
    const w = await sheetMedAvbryt(b, 4, "Lukk");
    if (w < 0) return;
    if (w === 0) {
      if (x.ferdig) {
        x.ferdig = false;
        delete x.slutt;
        lagreMan();
      } else {
        await merkFerdig(x.navn);
        return;
      }
    } else if (w === 1) {
      try {
        const mapper = await autoProsjektPdf(x.navn, lastInnst());
        await melding("PDF lagret", mapper.length ? `Lagret i Rapporter:\n${mapper[0]}` : "Ingen timer på prosjektet ennå.");
      } catch (e) {
        await melding("Kunne ikke lage PDF", String(e && e.message ? e.message : e));
      }
    } else {
      const t = new GAlert();
      t.title = w === 2 ? "Referanse" : "Nytt navn";
      t.addTextField(w === 2 ? "Kunde eller prosjektnr" : "Navn", w === 2 ? x.ref || "" : x.navn);
      t.addAction("Lagre");
      t.addCancelAction("Avbryt");
      if ((await t.present()) === 0) {
        const tekst = t.textFieldValue(0).trim();
        if (w === 2) {
          x.ref = tekst;
          lagreMan();
        } else if (tekst && tekst !== x.navn) {
          if (lastMan().prosjekter.some(y => y.navn === tekst)) await melding("Navnet finnes allerede", `Det finnes allerede et prosjekt som heter «${tekst}».`);
          else {
            const r = byttProsjektNavn(x.navn, tekst);
            await melding("Navn endret", `«${r.gammel}» heter nå «${tekst}».\n\nOppdatert: ${r.linjer} timelinjer, ${r.notater} notater, ${r.bilder} bilder, ${r.ordrer} ordre.\nInnsendte (låste) perioder beholder det gamle navnet.`);
            navn = tekst;
          }
        }
      }
    }
  }
}

// Aktive øverst, de 5 nyeste ferdige under, resten under «Eldre ferdige»
async function prosjekterMeny() {
  const mm = lastMan();
  let ny = false;
  Object.keys(mm.dager).forEach(k =>
    (mm.dager[k].linjer || []).forEach(li => {
      if (li.p && !mm.prosjekter.some(y => y.navn === li.p)) {
        mm.prosjekter.push({ navn: li.p, under: [] });
        ny = true;
      }
    })
  );
  if (ny) lagreMan();
  const merke = x => {
    const d = prosjektDatoer(x.navn);
    return x.ferdig ? `✓ ${x.navn}${d.start || d.slutt ? " · " + periodeTekst(d.start, d.slutt) : ""}` : `${x.navn}${d.start ? " · fra " + dmy(datoFraNøkkel(d.start)) : ""}${x.ref ? " · " + x.ref : ""}`;
  };
  const sluttAv = x => x.slutt || prosjektDatoer(x.navn).slutt || "";
  const ferdigSort = l => l.slice().sort((a, b) => (sluttAv(a) < sluttAv(b) ? 1 : sluttAv(a) > sluttAv(b) ? -1 : a.navn < b.navn ? -1 : 1));
  for (;;) {
    const alle = lastMan().prosjekter;
    if (!alle.length) {
      await melding("Ingen prosjekter ennå", "Prosjekter opprettes når du velger «Nytt prosjekt» ved stempling eller prosjekttid.");
      return;
    }
    const aktive = alle.filter(x => !x.ferdig).sort((a, b) => ((b.sist || "") < (a.sist || "") ? -1 : (b.sist || "") > (a.sist || "") ? 1 : a.navn < b.navn ? -1 : 1));
    const ferdige = ferdigSort(alle.filter(x => x.ferdig));
    const nyeste = ferdige.slice(0, 5);
    const eldre = ferdige.slice(5);
    const a = new GAlert();
    a.title = "Prosjekter";
    a.message = `${aktive.length} aktive${ferdige.length ? ` · ${ferdige.length} ferdige (✓)` : ""}`;
    const valg = [];
    aktive.concat(nyeste).forEach(x => {
      a.addAction(merke(x));
      valg.push(x.navn);
    });
    if (eldre.length) {
      a.addAction(`Eldre ferdige (${eldre.length}) …`);
      valg.push(null);
    }
    const v = await sheetMedAvbryt(a, valg.length, "Ferdig");
    if (v < 0) return;
    if (valg[v] !== null) {
      await prosjektValg(valg[v]);
      continue;
    }
    for (;;) {
      const e = new GAlert();
      e.title = "Eldre ferdige";
      const el = ferdigSort(lastMan().prosjekter.filter(x => x.ferdig)).slice(5);
      if (!el.length) break;
      el.forEach(x => e.addAction(merke(x)));
      const w = await sheetMedAvbryt(e, el.length, "Tilbake");
      if (w < 0) break;
      await prosjektValg(el[w].navn);
    }
  }
}

// Data til prosjektrapport: alle linjer for stedet i datoområdet (nøkler), evt. bare ett prosjekt
function prosjektData(sted, fraNøk, tilNøk, filter, underFilter) {
  const m = lastMan();
  const per = {};
  const nøkler = Object.keys(m.dager).filter(k => k.startsWith(sted + "|")).map(k => k.slice(sted.length + 1)).filter(n => n >= fraNøk && n <= tilNøk).sort();
  nøkler.forEach(nøk =>
    hentReg(sted, nøk).linjer.forEach(l => {
      if (filter && filter !== l.p) return;
      if (underFilter && !underFilter.includes(l.u || "Uten underkategori")) return;
      const x = per[l.p] || (per[l.p] = { navn: l.p, min: 0, under: [], linjer: [], dager: new Set(), dagDetalj: {} });
      const dd = x.dagDetalj[nøk] || (x.dagDetalj[nøk] = { nøk, dato: datoFraNøkkel(nøk), min: 0, linjer: [] });
      dd.min += l.min;
      dd.linjer.push(`${l.u || "Uten underkategori"} · ${tidTekst(l.min)}${l.b ? " · " + l.b : ""}`);
      x.min += l.min;
      x.dager.add(nøk);
      const un = l.u || "Uten underkategori";
      let u = x.under.find(y => y.navn === un);
      if (!u) x.under.push((u = { navn: un, min: 0, dager: new Set() }));
      u.min += l.min;
      u.dager.add(nøk);
      x.linjer.push({ dato: datoFraNøkkel(nøk), u: un, b: l.b || "", min: l.min });
    })
  );
  return Object.keys(per)
    .sort()
    .map(n => {
      const x = per[n];
      const meta = m.prosjekter.find(y => y.navn === n) || {};
      return { navn: n, ref: meta.ref || "", min: x.min, dager: x.dager.size, dagDetalj: Object.keys(x.dagDetalj).sort().map(k => x.dagDetalj[k]), under: x.under.map(u => ({ navn: u.navn, min: u.min, dager: u.dager.size })), linjer: x.linjer };
    });
}

// Dialog: periode og prosjekt, så PDF. per = valgt periode fra hovedflyten (eller null)
async function prosjektRapportDialog(sted, innst, per) {
  const nå = new Date();
  const valg = [];
  const a = new GAlert();
  a.title = "Prosjektrapport";
  a.message = "Hvilken periode?";
  const leggTil = (t, fra, til) => {
    a.addAction(t);
    valg.push({ fra, til });
  };
  leggTil("Alle datoer", "0000-01-01", "9999-12-31");
  if (per) leggTil(`Valgt periode (${dmy(per.fra)}–${dmy(new Date(per.til.getTime() - 1))})`, dagNøkkel(per.fra), dagNøkkel(new Date(per.til.getTime() - 1)));
  leggTil("Denne måneden", dagNøkkel(new Date(nå.getFullYear(), nå.getMonth(), 1)), dagNøkkel(new Date(nå.getFullYear(), nå.getMonth() + 1, 0)));
  leggTil("Forrige måned", dagNøkkel(new Date(nå.getFullYear(), nå.getMonth() - 1, 1)), dagNøkkel(new Date(nå.getFullYear(), nå.getMonth(), 0)));
  const v = await sheetMedAvbryt(a, valg.length, "Avbryt");
  if (v < 0) return;
  const { fra, til } = valg[v];
  const alle = prosjektData(sted, fra, til, null);
  if (!alle.length) return melding("Ingen prosjekttid", "Fant ingen prosjektlinjer i den perioden.");
  const b = new GAlert();
  b.title = "Hvilket prosjekt?";
  b.addAction("Alle prosjekter");
  alle.forEach(x => b.addAction(`${x.navn} (${tidTekst(x.min)})`));
  const w = await sheetMedAvbryt(b, alle.length + 1, "Avbryt");
  if (w < 0) return;
  let data = w === 0 ? alle : [alle[w - 1]];
  let valgtUnder = null;
  // Underkategorier: alle, eller et utvalg (bare når ett prosjekt er valgt)
  if (w > 0 && data[0].under.length > 1) {
    const valgt = new Set();
    for (;;) {
      const u = new GAlert();
      u.title = "Underkategorier";
      u.message = valgt.size ? `${valgt.size} valgt. Trykk for å slå av/på.` : "Alle underkategorier tas med. Trykk for å velge bare noen.";
      data[0].under.forEach(x => u.addAction(`${valgt.has(x.navn) ? "✓ " : ""}${x.navn} (${tidTekst(x.min)})`));
      u.addAction(valgt.size ? "Ferdig" : "Ta med alle");
      const uv = await sheetMedAvbryt(u, data[0].under.length + 1, "Avbryt");
      if (uv < 0) return;
      if (uv === data[0].under.length) break;
      const n = data[0].under[uv].navn;
      if (valgt.has(n)) valgt.delete(n);
      else valgt.add(n);
    }
    if (valgt.size) {
      valgtUnder = [...valgt];
      data = prosjektData(sted, fra, til, data[0].navn, valgtUnder);
    }
  }
  const bq = new GAlert();
  bq.title = "Notater og bilder";
  bq.message = "Notater og bilder som hører til prosjektet tas med, også kommentarene til bildene. Bilder gjør PDF-en større.";
  bq.addAction("Med notater og bilder");
  bq.addAction("Med notater, uten bilder");
  bq.addAction("Bare timer og datoer");
  const bv = await sheetMedAvbryt(bq, 3, "Avbryt");
  if (bv < 0) return;
  await prosjektPdfFraData(sted, innst, data, w === 0, bv, valgtUnder, false);
}

// Bygger og lagrer prosjektrapporten. bv: 0 = notater og bilder, 1 = bare notater, 2 = bare timer. stille: lagres i Rapporter uten dialoger
async function prosjektPdfFraData(sted, innst, data, alleP, bv, valgtUnder, stille, datoSuffiks) {
  data.forEach(pr =>
    pr.dagDetalj.forEach(dg => {
      const n = hentNotat(sted, dg.nøk);
      dg.tekst = bv <= 1 ? [n.felles, ...n.pnotater.filter(t => t.p === pr.navn).map(t => t.t), ...sjefNotater(dg.nøk, pr.navn).map(x => "Sjef: " + x.tekst)].filter(Boolean).join("\n") : "";
      const sjefB = bv === 0 ? sjefNotater(dg.nøk, pr.navn).filter(x => x.bilde).map(x => sjefBildeB64(x.id)).filter(Boolean) : [];
      dg.bilder =
        bv === 0
          ? n.bilder
              .filter(b => !b.pf && (b.p === pr.navn || (b.f && !b.p)) && (!valgtUnder || !b.u || valgtUnder.includes(b.u)))
              .map(b => {
                try {
                  return { b: fm.read(bildeUtSti(b, n.bilder)).toBase64String(), k: [b.u, b.k].filter(Boolean).join(": ") };
                } catch (e) {
                  return null;
                }
              })
              .filter(Boolean)
              .concat(sjefB)
          : [];
    })
  );
  // Ordren (kunde, beskrivelse, notater og bilder) følger med på første dag i prosjektet
  data.forEach(pr => {
    const ord = ordreForProsjekt(pr.navn);
    if (!ord || !pr.dagDetalj.length || bv > 1) return;
    const r = ordreRapport(ord, bv === 0);
    const dg0 = pr.dagDetalj[0];
    dg0.tekst = [r.tekst, dg0.tekst].filter(Boolean).join("\n");
    dg0.bilder = r.bilder.concat(dg0.bilder || []);
  });
  const tot = data.reduce((t, x) => t + x.min, 0);
  const alleDatoer = data.flatMap(x => x.linjer.map(l => l.dato)).sort((x, y) => x - y);
  const c = {
    sted,
    ansatt: innst.ansatt || "",
    stilling: innst.stilling || "",
    fra: alleDatoer[0],
    til: new Date(+alleDatoer[alleDatoer.length - 1] + 86400000),
    tittel: "Prosjektrapport",
    sumLabel: alleP ? "Sum prosjekttimer" : `Sum ${data[0].navn}${datoSuffiks ? " " + datoSuffiks : ""}`,
    sumTekst: tidTekst(tot),
    prosjektDetalj: data,
  };
  return await lagreFil(byggPdf([], c, "prosjekt"), `Prosjektrapport ${alleP ? "alle" : data[0].navn} ${dagNøkkel(alleDatoer[0])} – ${dagNøkkel(alleDatoer[alleDatoer.length - 1])}.pdf`, innst, stille);
}

// Enkel forside (menyer): stempling, prosjekt og notat – uten tidslinjefil. Returnerer "tidslinje" eller null (avslutt)
async function forside(innst, sted) {
  for (;;) {
    const nå = new Date();
    const nøk = dagNøkkel(nå);
    const reg = hentReg(sted, nøk);
    const ak = lastMan().aktiv;
    const fordelt = reg.linjer.reduce((t, l) => t + l.min, 0);
    const a = new GAlert();
    a.title = `${sted} – ${UKEDAG[nå.getDay()]} ${dmy(nå)}`;
    const linjer = [`Inn: ${reg.start || "ikke stemplet"} · Ut: ${reg.slutt || "–"}`];
    if (ak) linjer.push(`Pågår: ${puTekst(ak)} siden ${hm(new Date(ak.fra))}${ak.nøk !== nøk ? " (" + ak.nøk + ")" : ""}`);
    if (fordelt) linjer.push(`Prosjekttid i dag: ${tidTekst(fordelt)}`);
    a.message = linjer.join("\n");
    const kanUt = reg.start && !reg.slutt;
    const valg = [
      [kanUt ? "Stemple ut …" : "Stemple inn …", kanUt ? "ut" : "inn"],
      ["Start/bytt prosjekt …", "bytt"],
      ["Notat og bilder i dag", "notat"],
      ["Registrering …", "reg"],
      ["Rapporter …", "rapporter"],
      ...(synkAktiv(innst) && ventendeForslag().length ? [[`Forslag fra sjef (${ventendeForslag().length})`, "forslag"]] : []),
      ["Tidslinje: importer og se oversikt →", "oversikt"],
      ["Innstillinger", "innst"],
    ];
    valg.forEach(x => a.addAction(x[0]));
    const v = await sheetMedAvbryt(a, valg.length, "Avslutt");
    if (v < 0) return null;
    const t = valg[v][1];
    if (t === "inn") await stempleInn(sted);
    else if (t === "ut") await stempleUt(sted);
    else if (t === "bytt") await byttProsjekt(sted);
    else if (t === "notat") await dagsside(sted, nøk, null, null);
    else if (t === "reg") await registreringMeny(sted, nøk);
    else if (t === "rapporter") {
      if ((await rapportMeny(innst, sted)) === "tidslinje") return "tidslinje";
    } else if (t === "oversikt") return "tidslinje";
    else if (t === "forslag") await forslagMeny(innst);
    else if (t === "innst") await redigerInnstillinger(innst, null);
    await synkHvisSkitten(innst);
  }
}
async function registreringMeny(sted, nøk) {
  for (;;) {
    const a = new GAlert();
    a.title = "Registrering";
    const valg = [
      ["Stemple inn …", "inn"],
      ["Stemple ut …", "ut"],
      ["Legg til prosjekttid i dag", "tid"],
      ["Andre dager: tider, prosjekt, notat", "andre"],
      ["Prosjekter (ferdig, referanse)", "prosjekter"],
    ];
    valg.forEach(x => a.addAction(x[0]));
    const v = await sheetMedAvbryt(a, valg.length, "Lukk");
    if (v < 0) return;
    const t = valg[v][1];
    if (t === "inn") await stempleInn(sted);
    else if (t === "ut") await stempleUt(sted);
    else if (t === "tid") await dagsside(sted, nøk, null, null);
    else if (t === "andre") await andreDager(sted);
    else if (t === "prosjekter") await prosjekterMeny();
  }
}
// Rapporter: prosjektrapport og logg virker uten tidslinje; timeliste/regneark/dagsrapport krever den
async function rapportMeny(innst, sted) {
  for (;;) {
    const a = new GAlert();
    a.title = "Rapporter";
    const valg = [
      ["Prosjektrapport (PDF)", "prosjekt"],
      ["Innsendingslogg", "logg"],
      ["Timeliste, regneark og dagsrapport – uten tidslinje", "uten"],
      ["Timeliste, regneark og dagsrapport – med tidslinje →", "tidslinje"],
    ];
    valg.forEach(x => a.addAction(x[0]));
    const v = await sheetMedAvbryt(a, valg.length, "Lukk");
    if (v < 0) return null;
    const t = valg[v][1];
    if (t === "prosjekt") await prosjektRapportDialog(sted, innst, null);
    else if (t === "logg") await visLogg(sted, null);
    else if (t === "uten") await tidslinjeØkt(innst, null, true);
    else return "tidslinje";
  }
}

// Data til den grafiske forsiden
function forsideData(sted, innst) {
  const nå = new Date();
  const nøk0 = dagNøkkel(nå);
  const m = lastMan();
  const reg = hentReg(sted, nøk0);
  const ak = m.aktiv;
  const fordelt = reg.linjer.reduce((t, l) => t + l.min, 0);
  const kanUt = reg.start && !reg.slutt;
  const nøkler = new Set(
    Object.keys(m.dager)
      .concat(Object.keys(lastNotater()))
      .concat(lastSynk().notater.map(n => regNøkkel(sted, n.dag)))
      .filter(k => k.startsWith(sted + "|"))
      .map(k => k.slice(sted.length + 1))
  );
  const kort = [...nøkler]
    .sort()
    .reverse()
    .slice(0, 10)
    .map(nøk => {
      const r = hentReg(sted, nøk);
      const n = hentNotat(sted, nøk);
      const a = tilMin(r.start);
      const b = tilMin(r.slutt);
      let timer = "–";
      if (a !== null && b !== null && b > a) {
        const lunsj = r.lunsj !== null ? r.lunsj : b - a > LUNSJ_GRENSE_MIN ? innst.lunsjMin || 0 : 0;
        timer = tidTekst(b - a - lunsj);
      }
      const pt = r.linjer.reduce((t, l) => t + l.min, 0);
      return {
        nøk,
        dato: datoFraNøkkel(nøk),
        tid: a === null && b === null ? "Ingen tider" : `${r.start || "–"} – ${r.slutt || "–"}`,
        info: pt ? `Prosjekttid ${tidTekst(pt)}` : r.lunsj !== null ? `Lunsj ${r.lunsj} min` : "Manuell registrering",
        timer,
        linjer: (() => {
          const per = {};
          r.linjer.forEach(l => (per[l.p] = (per[l.p] || 0) + l.min));
          const nn = Object.keys(per).map(p => `${p} ${tidTekst(per[p])}`);
          const sj = sjefNotater(nøk).length;
          return (nn.length ? [nn.join(" · ")] : []).concat(sj ? [`${sj} notat${sj > 1 ? "er" : ""} fra sjef`] : []);
        })(),
        notat: notatTekstAlle(n),
        antallNotat: (n.tekst ? 1 : 0) + (n.felles ? 1 : 0) + n.pnotater.length + n.bilder.length,
      };
    });
  return {
    sted,
    dato: `${UKEDAG[nå.getDay()]} ${dmy(nå)}`,
    stor: reg.start && reg.slutt ? `${reg.start} – ${reg.slutt}` : reg.start ? `Inn ${reg.start}` : "Ikke stemplet",
    liten: ak ? `Pågår: ${puTekst(ak)} siden ${hm(new Date(ak.fra))}${ak.nøk !== nøk0 ? " (" + ak.nøk + ")" : ""}` : "",
    tiles: [
      [reg.start || "–", "inn"],
      [reg.slutt || "–", "ut"],
      [tidTekst(fordelt), "prosjekttid i dag"],
    ],
    grupper: [
      {
        tittel: "Daglig",
        knapper: [
          ["stempel", kanUt ? "Stemple ut …" : "Stemple inn …", kanUt ? "avslutter dagen" : "starter dagen", true],
          ["prosjektmodus", "Prosjektmodus", "start og bytt prosjekt", false],
          ["notat", "Notat og bilder i dag", "tekst og bilder", false],
          ...(synkAktiv(innst) && ventendeForslag().length ? [["forslag", `Forslag fra sjef (${ventendeForslag().length})`, "godkjenn eller avslå", true]] : []),
        ],
      },
      {
        tittel: "Finn",
        knapper: [
          ["sok", "Søk", "notater, bilder, kunder", false],
          ["ordre", "Ordrer", "kunder og bestillinger", false],
        ],
      },
      {
        tittel: "Mer",
        knapper: [
          ["prosjekter", "Prosjekter", "navn, ferdig, referanse", false],
          ["reg", "Registrering", "andre dager", false],
          ["rapporter", "Rapporter", "prosjekt, logg, timeliste", false],
          ["tidslinje", "Tidslinje", "importer og se oversikt", false],
          ...(synkAktiv(innst) ? [["tilsjef", "Oppgave til sjef", "legges på nettsiden hans", false]] : []),
        ],
      },
    ],
    lenker: [["innst", "⚙ Innstillinger"]],
    kort,
    stempelType: kanUt ? "ut" : "inn",
    test: TESTMODUS,
    sist: sistSendtTekst(sted),
    varsel: påminnelseTekst(innst),
  };
}


// ==== PROSJEKTMODUS START
// Egen forside bare for prosjekter: trykk et prosjekt for å starte/bytte, avslutt pågående, nytt prosjekt, notat. «Gå til startsiden» viser alt.
function prosjektmodusData(sted, innst) {
  const nå = new Date();
  const nøk0 = dagNøkkel(nå);
  const m = lastMan();
  const reg = hentReg(sted, nøk0);
  const ak = m.aktiv;
  const minI = {};
  reg.linjer.forEach(l => (minI[l.p] = (minI[l.p] || 0) + l.min));
  const rekke = [];
  Object.keys(m.dager)
    .filter(k => k.startsWith(sted + "|"))
    .sort()
    .reverse()
    .forEach(k => (m.dager[k].linjer || []).forEach(l => l.p && !rekke.includes(l.p) && rekke.push(l.p)));
  const åpne = m.prosjekter.filter(x => !x.ferdig).map(x => x.navn);
  const navn = rekke.filter(n => åpne.includes(n)).concat(åpne.filter(n => !rekke.includes(n)).sort());
  if (ak && !navn.includes(ak.p)) navn.unshift(ak.p);
  const akMin = ak ? Math.max(0, Math.round((+nå - ak.fra) / MIN)) : 0;
  const sum = Object.keys(minI).reduce((t, k) => t + minI[k], 0) + akMin;
  const fd = forsideData(sted, innst);
  // Sist brukte kombinasjoner prosjekt + kategori, nyeste først (ikke den som pågår nå)
  const kombo = [];
  const leggTil = (p, u) => {
    u = u || "";
    if (!p || !åpne.includes(p) || (ak && ak.p === p && (ak.u || "") === u)) return;
    if (!kombo.some(x => x.p === p && x.u === u)) kombo.push({ p, u });
  };
  if (m.siste) leggTil(m.siste.p, m.siste.u);
  Object.keys(m.dager)
    .filter(k => k.startsWith(sted + "|"))
    .sort()
    .reverse()
    .forEach(k => (m.dager[k].linjer || []).slice().reverse().forEach(l => leggTil(l.p, l.u)));
  const sistKnapper = kombo.slice(0, 4).map(x => ["pkombo", x.p, x.u || "uten kategori", false, x.p + "§" + x.u]);
  const alle = navn.map(n => ["pstart", n, minI[n] ? `${tidTekst(minI[n])} i dag` : "ikke i dag", false, n]);
  const grupper = [];
  if (sistKnapper.length) grupper.push({ tittel: "Sist brukt · ett trykk starter", knapper: sistKnapper });
  grupper.push({ tittel: "Alle prosjekter", knapper: alle });
  return {
    sted: `Prosjekter · ${sted}`,
    stor: ak ? "Prosjekter" : "Ingen pågår",
    dato: fd.dato,
    liten: `${tidTekst(sum)} i dag · ${navn.length} åpne prosjekter`,
    tiles: [],
    lenker: [
      ["pnytt", "＋ Nytt prosjekt"],
      ["prosjekter", "Rediger"],
      ["hjem", "Startside"],
    ],
    grupper,
    stripeHtml: stripeHtml(sted, nøk0),
    stort: ak
      ? {
          etikett: `Pågår nå · ${tidTekst(akMin)}`,
          tittel: ak.p,
          sub: `${ak.u ? ak.u + " · " : ""}siden ${hm(new Date(ak.fra))}`,
          knapper: [
            ["pbytt", "Bytt kategori", "starter fra nå"],
            ["pbyttkl", "Bytt kategori med klokkeslett", "velg tid, f.eks. 11:30"],
          ],
          avslutt: ["pstopp", "Avslutt pågående"],
        }
      : null,
    kort: fd.kort.filter(k => k.nøk === nøk0),
    tittelKort: "I dag · trykk for å endre",
    tomTekst: "Ingen timer ført i dag ennå. Trykk et prosjekt for å starte.",
    test: TESTMODUS,
    sist: "",
    varsel: "",
  };
}
// Kalles av siden hvert halve minutt: synker hvis det er over 20 sekunder siden sist
async function oppdaterSynk(innst) {
  const sd = lastSynk();
  if (!synkAktiv(innst) || Date.now() - (sd._poll || 0) < 20000) return;
  sd._poll = Date.now();
  await synkNå(innst);
}
async function prosjektModus(innst, wvIn) {
  const sted0 = await finnSted(innst, null);
  if (!sted0) return;
  const st = () => innst.sisteJobb || sted0;
  const kjør = async (type, n, wv) => {
    const sted = st();
    if (type === "oppdater") {
      await oppdaterSynk(innst);
      return;
    }
    if (type === "oppg") await oppgaveMeny(innst, n, sted);
    else if (type === "tilsjef") await oppgaveTilSjef(innst);
    else if (type === "pstart") {
      const u = await velgUnder(n);
      if (u === undefined) return;
      await byttProsjekt(sted, { prosjekt: { p: n, u }, spør: false, stille: true });
    } else if (type === "pbytt" || type === "pbyttkl") {
      const ak = lastMan().aktiv;
      if (ak) {
        const u = await velgUnder(ak.p);
        if (u !== undefined) await byttProsjekt(sted, { prosjekt: { p: ak.p, u }, spør: type === "pbyttkl", stille: true });
      }
    } else if (type === "pkombo") {
      const [p, u] = String(n).split("§");
      await byttProsjekt(sted, { prosjekt: { p, u: u || "" }, spør: false, stille: true });
    } else if (type === "pstopp") await byttProsjekt(sted, { prosjekt: null, spør: false, stille: true });
    else if (type === "pnytt") {
      const t = new GAlert();
      t.title = "Nytt prosjekt";
      t.addTextField("f.eks. Kulturhuset", "");
      t.addAction("Lagre og start");
      t.addCancelAction("Avbryt");
      if ((await t.present()) >= 0) {
        const p = t.textFieldValue(0).trim();
        if (p && (await bekreftNyttNavn(p))) {
          const u = await velgUnder(p);
          if (u !== undefined) await byttProsjekt(sted, { prosjekt: { p, u }, spør: false, stille: true });
        }
      }
    } else if (type === "prosjekter") await prosjekterMeny();
    else if (type === "notat" || type === "dag") await dagsside(sted, n || dagNøkkel(new Date()), null, null);
    else if (type === "hjem") {
      await forsideVis(innst, wv);
      return "ferdig";
    }
    await synkHvisSkitten(innst);
  };
  await grafiskSide(
    y => byggForsideHtml(oppgaverTilGrupper(Object.assign(prosjektmodusData(st(), innst), { y, poll: true }))),
    kjør,
    () => JSON.stringify([lastMan(), lastNotater(), innst.sisteJobb, lastSynk().behandlet, lastSynk().oppgaver, lastSynk().oppgStatus, lastSynk().sjefStatus]),
    wvIn
  );
}
// ==== PROSJEKTMODUS SLUTT

// Argumenter fra URL eller Snarvei: handling=start|slutt|bytt|idag, prosjekt, under, tid=HH:MM, spør=nei, sted
function lesArgumenter() {
  const o = {};
  try {
    if (typeof args === "undefined") return o;
    const q = args.queryParameters || {};
    Object.keys(q).forEach(k => (o[k.toLowerCase()] = String(q[k])));
    let sp = args.shortcutParameter;
    if (typeof sp === "string" && /^\s*\{/.test(sp)) {
      try {
        sp = JSON.parse(sp);
      } catch (e) {}
    }
    if (sp && typeof sp === "object") Object.keys(sp).forEach(k => (o[k.toLowerCase()] = String(sp[k])));
    else if (typeof sp === "string" && sp.trim() && !o.handling) o.handling = sp.trim();
  } catch (e) {}
  if (o.handling) o.handling = o.handling.toLowerCase();
  return o;
}
async function kjørHandling(innst, o) {
  const sted = await finnSted(innst, o.sted);
  if (!sted) return;
  const opt = { spør: !/^(nei|false|0)$/i.test(o["spør"] || o.sporr || ""), tid: o.tid };
  // om=15 (start om 15 min) eller siden=30 (startet for 30 min siden) hopper over spørsmålet om klokkeslett
  const forskyv = parseInt(o.om || (o.siden ? "-" + o.siden : ""), 10);
  if (!opt.tid && !isNaN(forskyv)) opt.tid = hm(new Date(Date.now() + forskyv * MIN));
  if (o.prosjekt) opt.prosjekt = /^(ingen|nei|-)$/i.test(o.prosjekt) ? null : { p: o.prosjekt, u: o.under || "" };
  const h = o.handling;
  if (h === "start" || h === "inn") await stempleInn(sted, opt);
  else if (h === "slutt" || h === "ut") await stempleUt(sted, opt);
  else if (h === "bytt" || h === "prosjekt") await byttProsjekt(sted, opt);
  else if (h === "idag") await hovedløkke(innst);
  else if (h === "prosjekter" || h === "prosjektmodus") {
    SNARVEI = false; // egen side med grafiske dialoger
    GRAFISK_DIALOG = !innst.enkelVisning;
    await prosjektModus(innst);
  }
  else return false;
  return true;
}
// ==== MANUELL REGISTRERING, PROSJEKT OG STEMPLING SLUTT

// ===== Dagsside: tider, prosjekttid, bilder med kommentar og prosjektnotater på én side =====
const DAGSIDE_CSS = `
.ds h1{font-size:26px;margin:0 0 2px}
.ds .sub{color:var(--mut);margin:0 0 12px}
.kort2{background:var(--kort);border-radius:14px;padding:12px;margin:0 0 12px}
.kort2 h3{margin:0 0 8px;font-size:12px;font-weight:600;color:var(--mut);letter-spacing:.05em;text-transform:uppercase}
.rad2{display:flex;justify-content:space-between;align-items:center;gap:8px}
.tidg{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.tlv{overflow-x:auto;-webkit-overflow-scrolling:touch;background:var(--grå);border-radius:10px}
.tl{position:relative;height:104px}
.th2{position:absolute;top:0;bottom:0;border-left:1px solid rgba(128,128,128,.3);font-size:11px;color:var(--mut);padding:2px 0 0 3px;pointer-events:none}
.bx{position:absolute;top:24px;height:52px;border-radius:7px;color:#fff;font-size:11px;line-height:1.25;padding:5px 6px;box-sizing:border-box;overflow:hidden;touch-action:pan-x;user-select:none;-webkit-user-select:none}
.bx span{pointer-events:none;display:block;white-space:nowrap;text-shadow:0 0 2px rgba(0,0,0,.35)}
.bx.sel{outline:2px solid #fff;outline-offset:-2px;touch-action:none;z-index:2;box-shadow:0 0 0 2px var(--acc)}
.bx.sel:before,.bx.sel:after{content:"";position:absolute;top:0;bottom:0;width:11px;background:rgba(255,255,255,.4)}
.bx.sel:before{left:0}.bx.sel:after{right:0}
.bx.akt{opacity:.9;border:2px dashed #fff;background-image:repeating-linear-gradient(135deg,rgba(255,255,255,.18) 0 6px,transparent 6px 12px)}
.tmk{position:absolute;top:80px;font-size:11px;color:var(--mut);pointer-events:none}
.tlb{font-size:13px;margin-top:8px;display:flex;justify-content:space-between;align-items:center;gap:8px;min-height:30px}
.tlb i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:6px}
.lg2{display:flex;flex-wrap:wrap;gap:4px 12px;font-size:12px;margin-top:6px;color:var(--mut)}
.lg2 i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:5px}
.fso{position:fixed;left:0;top:0;right:0;bottom:0;z-index:50;background:var(--bg,#f2f2f7);overflow:hidden}
.fsbar{display:flex;justify-content:space-between;align-items:center;gap:8px}.fsbar b{font-size:17px}
.fso .tl{height:200px}.fso .bx{top:30px;height:110px;font-size:13px;padding:7px 9px}
.fso .th2.half{border-left-style:dashed;opacity:.6}.fso .tmk{top:146px;font-size:12px}.fso .tmk.e{transform:translateX(-100%)}
.fsbar .ch,.nud .ch{min-height:44px;min-width:44px;display:inline-flex;align-items:center;justify-content:center;font-size:16px;margin:0 0 0 8px;touch-action:manipulation;box-sizing:border-box}
.fsbar>span{display:flex;align-items:center}
.fsin.kort .tl{height:140px}.fsin.kort .bx{top:24px;height:66px}.fsin.kort .tmk{top:96px}.fsin.kort .lg2{display:none}.fsin.kort .tlb{min-height:0;margin-top:4px}.fsin.kort .nud{margin-top:4px}
.bx.lun{background:#8e8e93;background-image:repeating-linear-gradient(135deg,rgba(255,255,255,.22) 0 6px,transparent 6px 12px);color:#fff}
.bx.lun.auto{opacity:.7;border:2px dashed rgba(255,255,255,.8)}
.nud{display:flex;align-items:center;gap:8px;margin-top:10px;font-size:13px;color:var(--mut)}
.nb{display:flex;justify-content:space-between;gap:8px;font-size:12px;color:var(--mut);padding:4px 2px}
.nb.gap{justify-content:center;color:var(--acc)}
.tidg label{font-size:12px;color:var(--mut);display:block;margin-bottom:2px}
input[type=time],input[type=text],textarea,select{font:inherit;width:100%;padding:9px 10px;border:0;border-radius:10px;background:var(--grå);color:var(--fg);-webkit-user-select:text;user-select:text;min-height:40px}
textarea{min-height:68px;resize:none}
.ch{display:inline-block;padding:6px 11px;border-radius:14px;background:var(--grå);font-size:14px;margin:0 6px 6px 0}
.ch.på{background:var(--acc2);color:var(--acc);font-weight:600}
.ch.ny{border:1px dashed var(--mut);background:none;color:var(--acc)}
.sum2{margin:10px 0 0;font-size:14px;color:var(--mut)}
.sum2 b{color:var(--fg)}.sum2 .feil{color:#ff453a;font-weight:600}
.pg{font-weight:600;margin:10px 0 4px;display:flex;justify-content:space-between}
.pg:first-of-type{margin-top:0}
.lr{display:flex;justify-content:space-between;align-items:center;padding:10px;background:var(--grå);border-radius:10px;margin:0 0 5px}
.lr small{color:var(--mut);display:block}
.ed{background:var(--grå);border-radius:12px;padding:10px;margin:0 0 8px}
.ed label{display:block;font-size:12px;color:var(--mut);margin:8px 0 4px}
.sp{display:flex;align-items:center;justify-content:center;gap:12px;margin:10px 0}
.sp .kn{width:44px;height:44px;border-radius:50%;background:var(--kort);display:flex;align-items:center;justify-content:center;font-size:24px}
.sp b{font-size:24px;min-width:120px;text-align:center}
.knapp2{display:block;text-align:center;padding:11px;border-radius:12px;background:var(--acc2);color:var(--acc);font-weight:600;margin:8px 0 0}
.knapp2.r{color:#ff453a;background:none}
.add2{border:1px dashed var(--mut);color:var(--acc);text-align:center;padding:10px;border-radius:10px;margin-top:6px}
.gr{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px}
.th{aspect-ratio:1;border-radius:10px;background:var(--grå) center/cover;position:relative}
.th span{position:absolute;left:4px;right:4px;bottom:4px;font-size:10px;background:#000a;color:#fff;border-radius:6px;padding:1px 5px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.th i{position:absolute;right:5px;top:4px;font-style:normal;background:#000a;color:#fff;border-radius:50%;width:18px;height:18px;font-size:11px;display:flex;align-items:center;justify-content:center}
.th.pl{display:flex;align-items:center;justify-content:center;border:1px dashed var(--mut);background:none;color:var(--acc);font-size:13px;text-align:center}
.ark{position:fixed;left:0;right:0;bottom:0;top:60px;background:var(--bg);border-radius:18px 18px 0 0;padding:14px 14px calc(30px + env(safe-area-inset-bottom));overflow:auto;box-shadow:0 -4px 24px #0006;z-index:20}
.ark h2{margin:0 0 10px;font-size:18px;display:flex;justify-content:space-between;text-transform:none;letter-spacing:0;color:var(--fg)}
.ark label{display:block;margin:10px 0 4px}
.ed .ch{background:var(--kort)}
.ed .ch.på{background:var(--acc2)}
.ark .stor{width:100%;aspect-ratio:4/3;border-radius:12px;background:var(--grå) center/contain no-repeat;margin-bottom:10px}
.pnotat{background:var(--grå);border-radius:12px;padding:8px;margin:0 0 8px}
.pnotat select{margin-bottom:6px;background:var(--kort)}
.lite{color:var(--mut);font-size:12px;margin:6px 0 0}
`;

function byggDagsHtml(D, y) {
  const data = JSON.stringify(D).replace(/</g, "\\u003c");
  return String.raw`<!doctype html><html lang="nb"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><style>
${OVERSIKT_CSS}
${DAGSIDE_CSS}
</style></head><body class="ds"><div id="app"></div><div id="ark"></div>${BILDE_HTML}
<script>
${BILDE_JS}
var D = ${data};
var Y0 = ${Math.max(0, Math.round(y || 0))};
var T = D.tider, L = D.linjer, B = D.bilder, N = D.pnotater, DN = D.dagnotat, FN = D.felles;
var pr = "", ed = -1, nyP = false, nyU = false, bOpen = (D.åpne === undefined || D.åpne === null || D.åpne < 0) ? null : D.åpne, nb = null, slettKlar = "";
function esc(t){return String(t==null?"":t).replace(/[&<>"]/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]})}
function tilMin(s){var m=/^(\d{1,2}):(\d{2})$/.exec(String(s||""));if(!m)return null;var t=+m[1]*60+ +m[2];return t<1440?t:null}
function tt(m){m=Math.round(m);var neg=m<0;m=Math.abs(m);var h=Math.floor(m/60),r=m%60;var s=h&&r?h+" t "+r+" min":h?h+" t":r+" min";return (neg?"-":"")+s}
function effStart(){return T.start!==null&&T.start!==undefined?T.start:D.std.start}
function effSlutt(){return T.slutt!==null&&T.slutt!==undefined?T.slutt:D.std.slutt}
function effLunsj(){return T.lunsj!==null&&T.lunsj!==undefined?T.lunsj:D.std.lunsj}
function endret(){return T.start!=null||T.slutt!=null||T.lunsj!=null}
function total(){
  var a=tilMin(effStart()),b=tilMin(effSlutt());
  if(a!==null&&b!==null&&b>a&&(endret()||!D.std.total)) return Math.max(0,b-a-(effLunsj()||0));
  return D.std.total||0;
}
function fmtT(m){m=Math.max(0,Math.min(1439,Math.round(m)));return ("0"+Math.floor(m/60)).slice(-2)+":"+("0"+m%60).slice(-2)}
function tider(){var c=tilMin(effStart());if(c===null)c=0;var r=[];L.forEach(function(l){var lf=tilMin(l.fra),lt=tilMin(l.til),f,t,ca;
  if(lf!==null&&lt!==null&&lt>lf){f=lf;t=lt;ca=false}else{f=c;t=c+l.min;ca=true}
  r.push({f:f,t:t,ca:ca});c=t});return r}
function mat(i){var x=tider()[i];if(!x||!L[i])return;L[i].fra=fmtT(x.f);L[i].til=fmtT(x.t)}
function grense(i,T2){var o=T2[i],lo=0,hi=1439,bf=-1,bt=1e9;T2.forEach(function(x,j){if(j===i)return;
  if(x.f<o.f&&x.f>bf){bf=x.f;lo=Math.max(lo,x.f+5)}
  if(x.t>o.t&&x.t<bt){bt=x.t;hi=Math.min(hi,x.t-5)}});
  var lp=lunsjPos();if(lp){if(lp.t<=o.f)lo=Math.max(lo,lp.t);else if(lp.f>=o.t)hi=Math.min(hi,lp.f)}
  return {lo:lo,hi:hi}}
function ovl(){var T2=tider().slice();var lq=lunsjPos();if(lq)T2.push({f:lq.f,t:lq.t});T2.sort(function(a,b){return a.f-b.f}),e=0,s=0;T2.forEach(function(x){if(x.f<e)s+=Math.min(e,x.t)-x.f;e=Math.max(e,x.t)});return s}
function ovlTekst(){var o=ovl(),h="";if(o>0)h+='<span class="ch" data-fixo="1" style="color:#ff453a">Overlapp '+tt(o)+' · Fjern</span>';
  var a=tilMin(effStart()),b=tilMin(effSlutt()),sm=0;L.forEach(function(l){sm+=l.min||0});
  if(a!==null&&b!==null&&b>a){var dag=b-a-(effLunsj()||0);if(sm>dag+4)h+='<span style="color:#ff453a;font-size:12px">Linjer '+tt(sm)+' &gt; dagen '+tt(dag)+'</span>'}return h}
function fiksOvl(){var idx=L.map(function(_,i){return i});for(var k=0;k<L.length;k++)mat(k);
  idx.sort(function(a,b){return tilMin(L[a].fra)-tilMin(L[b].fra)});var e=0;
  idx.forEach(function(i){var l=L[i],f=tilMin(l.fra),t=tilMin(l.til);if(f<e)f=e;if(t<f)t=f;l.fra=fmtT(f);l.til=fmtT(t);l.min=t-f;e=Math.max(e,t)});
  var lq=lunsjPos();if(!lq)return;if(lq.auto){T.lunsjFra=fmtT(lq.f)}
  var ny=[];L.forEach(function(l){var f=tilMin(l.fra),t=tilMin(l.til);
    if(t<=lq.f||f>=lq.t)return;
    if(f<lq.f&&t>lq.t){var c=JSON.parse(JSON.stringify(l));c.fra=fmtT(lq.t);c.til=fmtT(t);c.min=t-lq.t;ny.push(c);l.til=fmtT(lq.f);l.min=lq.f-f}
    else if(f<lq.f){l.til=fmtT(lq.f);l.min=lq.f-f}
    else if(t>lq.t){l.fra=fmtT(lq.t);l.min=t-lq.t}
    else{l.min=0}});
  ny.forEach(function(c){L.push(c)});
  for(var q=L.length-1;q>=0;q--)if(!(L[q].min>0))L.splice(q,1)}
function settTid(i,f,t){var T2=tider(),old=T2[i];if(!old)return;
  var g=grense(i,T2);f=Math.max(f,g.lo);t=Math.min(t,g.hi);if(t<f+5)return;
  for(var k=0;k<L.length;k++)mat(k);var T3=tider();
  T3.forEach(function(x,j){if(j===i)return;
    if(x.f<f&&x.t>f&&x.t<=t+0){L[j].til=fmtT(f);L[j].min=f-x.f}
    else if(x.f<t&&x.t>t&&x.f>=f){L[j].fra=fmtT(t);L[j].min=x.t-t}});
  L[i].fra=fmtT(f);L[i].til=fmtT(t);L[i].min=Math.max(0,t-f)}
var PX=2,sel=-1,drag=null,fs=false,rot=false,zi=1,PXF=[4,6,10,16],tlKey="";
function curPx(){return fs?PXF[zi]:PX}
function rotNå(){return fs&&rot&&window.innerHeight>window.innerWidth}
function farge(p){return (D.farger&&D.farger[p])||"#5b6770"}
function tlRange(){var T2=tider(),lo=1440,hi=0;T2.forEach(function(x){lo=Math.min(lo,x.f);hi=Math.max(hi,x.t)});
  var a=tilMin(effStart());if(a!==null)lo=Math.min(lo,a);var b=tilMin(effSlutt());if(b!==null)hi=Math.max(hi,b);
  if(D.aktiv){var af=tilMin(D.aktiv.fra),an=tilMin(D.aktiv.nå);if(af!==null)lo=Math.min(lo,af);if(an!==null)hi=Math.max(hi,an)}
  var lq=lunsjPos();if(lq){lo=Math.min(lo,lq.f);hi=Math.max(hi,lq.t)}
  if(lo>hi){lo=420;hi=960}
  lo=Math.max(0,Math.floor((lo-30)/60)*60);hi=Math.min(1440,Math.ceil((hi+30)/60)*60);
  if(hi-lo<480)hi=Math.min(1440,lo+480);return [lo,hi]}
function lunsjPos(){var len=effLunsj()||0;if(len<=0)return null;
  var lf=tilMin(T.lunsjFra);
  if(lf!==null)return {f:lf,t:Math.min(1439,lf+len),auto:false};
  var s0=tilMin(effStart()),e0=tilMin(effSlutt()),c=690;
  if(s0!==null&&e0!==null&&(c<s0+60||c+len>e0-60))c=Math.round(((s0+e0)/2-len/2)/5)*5;
  return {f:c,t:Math.min(1439,c+len),auto:true}}
function setLunsj(f,t){f=Math.max(0,f);t=Math.min(1439,t);if(t<f+5)t=f+5;T.lunsjFra=fmtT(f);T.lunsj=t-f}
function tlTekst(){
  if(sel===-2){var lp=lunsjPos();if(!lp)return '<span style="color:var(--mut)">Ingen lunsj. Velg lengde under Tider.</span>';
    return '<span><i style="background:#8e8e93"></i>Lunsj · <b>'+fmtT(lp.f)+'–'+fmtT(lp.t)+'</b> · '+tt(lp.t-lp.f)+(lp.auto?' (foreslått plass)':'')+'</span>'}
  if(sel<0||!L[sel])return '<span style="color:var(--mut)">Trykk en periode for å velge den. Dra i tomt område for å bla.</span>'+ovlTekst();
  var x=tider()[sel],l=L[sel];
  return '<span><i style="background:'+farge(l.p)+'"></i>'+esc(l.p)+(l.u?' › '+esc(l.u):'')+' · <b>'+fmtT(x.f)+'–'+fmtT(x.t)+'</b> · '+tt(x.t-x.f)+'</span><span class="ch" data-tled="1">Rediger</span>'+ovlTekst()}
function tmkHtml(T2,R,px){var h="";
  T2.forEach(function(x,i){
    if((x.t-x.f)*px>46||fs)h+='<div class="tmk" style="left:'+((x.f-R[0])*px)+'px">'+fmtT(x.f)+'</div>';
    if(fs&&(i===T2.length-1||T2[i+1].f!==x.t))h+='<div class="tmk e" style="left:'+((x.t-R[0])*px)+'px">'+fmtT(x.t)+'</div>'});
  return h}
function tlHtml(){
  var px=curPx(),R=tlRange(),T2=tider(),h='<div id="tlv" class="tlv"><div id="tl" class="tl" style="width:'+((R[1]-R[0])*px)+'px">';
  for(var m=R[0];m<R[1];m+=60)h+='<div class="th2" style="left:'+((m-R[0])*px)+'px">'+("0"+m/60).slice(-2)+'</div>';
  if(fs)for(var q=R[0];q<R[1];q+=30)if(q%60)h+='<div class="th2 half" style="left:'+((q-R[0])*px)+'px">:30</div>';
  L.forEach(function(l,i){var x=T2[i];
    h+='<div class="bx'+(sel===i?' sel':'')+'" data-bx="'+i+'" style="left:'+((x.f-R[0])*px)+'px;width:'+Math.max(8,(x.t-x.f)*px)+'px;background:'+farge(l.p)+(x.ca&&sel!==i?';opacity:.8':'')+'"><span>'+esc(l.p)+(l.u?'<br>'+esc(l.u):'')+'</span></div>';
    });
  h+=tmkHtml(T2,R,px);
  var lp2=lunsjPos();
  if(lp2)h+='<div class="bx lun'+(sel===-2?' sel':'')+(lp2.auto?' auto':'')+'" data-bx="-2" style="left:'+((lp2.f-R[0])*px)+'px;width:'+Math.max(8,(lp2.t-lp2.f)*px)+'px"><span>Lunsj'+(lp2.auto?' (ca.)':'')+'</span></div>';
  if(D.aktiv){var af=tilMin(D.aktiv.fra),an=tilMin(D.aktiv.nå);if(af!==null&&an!==null&&an>af)h+='<div class="bx akt" style="left:'+((af-R[0])*px)+'px;width:'+((an-af)*px)+'px;background:'+farge(D.aktiv.p)+';touch-action:pan-x"><span>'+esc(D.aktiv.p)+'<br>pågår</span></div>'}
  h+='</div></div><div id="tlb" class="tlb">'+tlTekst()+'</div>';
  var sett={},lg='';L.forEach(function(l){if(!sett[l.p]){sett[l.p]=1;lg+='<span><i style="background:'+farge(l.p)+'"></i>'+esc(l.p)+'</span>'}});
  if(lunsjPos())lg+='<span><i style="background:#8e8e93"></i>Lunsj</span>';
  return h+(lg?'<div class="lg2">'+lg+'</div>':'')}
function fsHtml(){
  var rn=rotNå(),land=window.innerWidth>window.innerHeight,pl=(rn||land)?74:14;
  var st=rn?'width:100vh;height:100vw;transform-origin:0 0;transform:translateX(100vw) rotate(90deg)':'width:100vw;height:100vh';
  var h='<div class="fsin'+((rn||land)?' kort':'')+'" style="position:absolute;left:0;top:0;overflow:hidden;display:flex;flex-direction:column;'+st+'">';
  h+='<div class="fsbar" style="padding:'+((rn||land)?'64px 96px 8px '+(pl+22)+'px':'168px 14px 8px 14px')+'"><b>Tidslinje</b><span><span class="ch" data-fsz="-1">−</span><span class="ch" data-fsz="1">+</span>'+(land?'':'<span class="ch" data-fsr="1">'+(rn?'Rett opp':'Roter')+'</span>')+'<span class="ch" data-fsx="1">Lukk</span></span></div>';
  h+='<div style="flex:1;display:flex;flex-direction:column;justify-content:center;padding:0 '+((rn||land)?74:14)+'px 24px '+pl+'px;min-height:0">'+tlHtml()+((sel>=0||sel===-2)?'<div class="nud">Start <span class="ch" data-nudge="l-5">−5</span><span class="ch" data-nudge="l5">+5</span>Slutt <span class="ch" data-nudge="r-5">−5</span><span class="ch" data-nudge="r5">+5</span></div>':'')+'</div></div>';
  return h}
function posTl(){
  var px=curPx(),R=tlRange(),T2=tider();
  document.querySelectorAll("#tl .bx[data-bx]").forEach(function(el){var x=T2[+el.dataset.bx];if(!x)return;el.style.left=((x.f-R[0])*px)+"px";el.style.width=Math.max(8,(x.t-x.f)*px)+"px"});
  var le=document.querySelector("#tl .bx.lun"),lp3=lunsjPos();if(le&&lp3){le.style.left=((lp3.f-R[0])*px)+"px";le.style.width=Math.max(8,(lp3.t-lp3.f)*px)+"px"}
  var tl0=document.getElementById("tl");if(tl0){tl0.querySelectorAll(".tmk").forEach(function(el){el.parentNode.removeChild(el)});tl0.insertAdjacentHTML("beforeend",tmkHtml(T2,R,px))}
  var b=document.getElementById("tlb");if(b)b.innerHTML=tlTekst()}
function fordelt(utenIx){var s=0;L.forEach(function(l,i){if(i!==utenIx)s+=l.min});return s}
function pNavn(){var a=[];D.prosjekter.forEach(function(p){a.push(p.navn)});return a}
function underFor(p){
  var u=[];var x=D.prosjekter.filter(function(q){return q.navn===p})[0];
  if(x&&x.under)x.under.forEach(function(n){if(u.indexOf(n)<0)u.push(n)});
  L.concat(B).forEach(function(l){if(l.p===p&&l.u&&u.indexOf(l.u)<0)u.push(l.u)});
  return u;
}
function sistP(){return L.length?L[L.length-1].p:(D.sistP||(D.prosjekter[0]&&D.prosjekter[0].navn)||"")}
function leggP(navn){if(navn&&!D.prosjekter.some(function(p){return p.navn===navn}))D.prosjekter.unshift({navn:navn,under:[]})}
function leggU(p,u){if(!u)return;leggP(p);var x=D.prosjekter.filter(function(q){return q.navn===p})[0];if(x.under.indexOf(u)<0)x.under.push(u)}
var tim=null;
window.__lagret=function(){var e=document.getElementById("lagret");if(!e){e=document.createElement("div");e.id="lagret";e.style.cssText="position:fixed;left:50%;bottom:22px;transform:translateX(-50%);background:rgba(0,0,0,.72);color:#fff;padding:7px 14px;border-radius:16px;font-size:13px;z-index:99;pointer-events:none;transition:opacity .3s";document.body.appendChild(e)}
  e.textContent="Lagret ✓";e.style.opacity="1";clearTimeout(window.__lt);window.__lt=setTimeout(function(){e.style.opacity="0"},1300)};
function nav(u){(window.__nav||function(x){location.href=x})(u)}
function snap(){return {tider:T,linjer:L,bilder:B,pnotater:N,dagnotat:DN,felles:FN}}
function lagre(){clearTimeout(tim);tim=setTimeout(function(){nav("tidpaasted://lagre?d="+encodeURIComponent(JSON.stringify(snap()))+"&y="+Math.round(window.scrollY)+"&t="+Date.now())},450)}
function handling(type,ekstra){clearTimeout(tim);var o=snap();o.x=ekstra||{};nav("tidpaasted://"+type+"?d="+encodeURIComponent(JSON.stringify(o))+"&y="+Math.round(window.scrollY)+"&t="+Date.now())}
function chips(liste,valgt,att,nyAtt){
  var h="";liste.forEach(function(n){h+='<span class="ch'+(n===valgt?' på':'')+'" '+att+'="'+esc(n)+'">'+esc(n)+'</span>'});
  if(nyAtt)h+='<span class="ch ny" '+nyAtt+'>+ Ny</span>';return h;
}
function bLab(b){return (b.p?b.p+(b.u?" › "+b.u:""):(b.f?"Felles":"Privat"))+(b.pf?" · Før":b.fo?" · Etter":"")}
function parAv(b){var id=b.fo||b.pf;if(!id)return null;for(var i=0;i<B.length;i++)if(B[i].id===id)return B[i];return null}
function visChips(cur,att,fAtt,pAtt,fOn,pOn){return '<span class="ch'+(fOn?' på':'')+'" '+fAtt+'="1">Felles</span><span class="ch'+(pOn?' på':'')+'" '+pAtt+'="1">Privat</span>'}
function oppdaterSum(){
  var el=document.getElementById("sum");if(!el)return;
  var t=total(),f=fordelt(-1),igjen=t-f;
  el.innerHTML="Timer <b>"+tt(t)+"</b> · fordelt <b>"+tt(f)+"</b> · "+(igjen<0?'<span class="feil">for mye: '+tt(-igjen)+'</span>':'ikke fordelt <b>'+tt(igjen)+'</b>');
}
function render(){
  var tv0=document.getElementById("tlv"),sl0=tv0?tv0.scrollLeft:null,nyKey=fs+"|"+zi+"|"+rotNå();
  if(nyKey!==tlKey)sl0=null;
  var h='<h1>'+esc(D.tittel)+'</h1><p class="sub">'+esc(D.sted)+'</p>';
  // Tider
  h+='<div class="kort2"><h3>Tider</h3><div class="tidg"><div><label>Inn</label><input type="time" id="ts" value="'+esc(effStart())+'"></div><div><label>Ut</label><input type="time" id="tu" value="'+esc(effSlutt())+'"></div></div>';
  h+='<div style="margin-top:8px"><label style="font-size:12px;color:var(--mut)">Lunsj</label><div style="margin-top:4px">';
  [0,15,30,45,60].forEach(function(m){h+='<span class="ch'+(effLunsj()===m?' på':'')+'" data-l="'+m+'">'+(m?m+' min':'Ingen')+'</span>'});
  h+='</div></div>';
  if(endret())h+='<div class="lite" data-tl="1" style="color:var(--acc)">Tilbake til tidslinjens tider</div>';
  else if(D.harTl)h+='<div class="lite">Tidene kommer fra tidslinjen. Endrer du dem, blir de manuelle.</div>';
  h+='<div class="sum2" id="sum"></div></div>';
  h+='<div class="kort2"><h3 style="display:flex;justify-content:space-between;align-items:center">Tidslinje<span class="ch" data-fs="1" style="text-transform:none;letter-spacing:0;margin:0">⤢ Fullskjerm</span></h3>'+(fs?'<div class="lite">Tidslinjen er åpen i fullskjerm.</div>':tlHtml())+'</div>';
  // Prosjekter
  h+='<div class="kort2"><h3>Prosjekttid</h3>';
  var rek=[],seen={};L.forEach(function(l,i){if(!seen[l.p]){seen[l.p]=1;rek.push(l.p)}});
  rek.forEach(function(p){
    var sum=0;L.forEach(function(l){if(l.p===p)sum+=l.min});
    h+='<div class="pg"><span>'+esc(p)+'</span><span>'+tt(sum)+'</span></div>';
    var TI=tider();
    L.forEach(function(l,i){
      if(l.p!==p)return;
      h+='<div class="lr" data-e="'+i+'"><span>'+esc(l.u||"Uten underkategori")+'<small>'+(TI[i].ca?'ca. ':'')+fmtT(TI[i].f)+'–'+fmtT(TI[i].t)+'</small>'+(l.b?'<small>'+esc(l.b)+'</small>':'')+(l.just?'<small>justert av '+esc(l.just.av||"sjef")+', var '+tt(l.just.var)+'</small>':'')+(l.fraSjef?'<small>lagt til av '+esc(l.fraSjef===true?"sjef":l.fraSjef)+'</small>':'')+'</span><span>'+tt(l.min)+' ›</span></div>';
      if(ed===i)h+=linjeEd(i);
    });
  });
  if(ed===L.length)h+=linjeEd(L.length);
  h+='<div class="add2" data-ny="1">+ Legg til tid</div></div>';
  // Bilder
  h+='<div class="kort2"><h3>Bilder</h3><div class="gr">';
  B.forEach(function(b,i){
    h+='<div class="th" data-b="'+i+'" style="background-image:url('+(D.thumbs[b.id]?"'"+D.thumbs[b.id]+"'":"none")+')"><span>'+esc(bLab(b))+'</span>'+(b.k?'<i>✎</i>':'')+'</div>';
  });
  h+='<div class="th pl" data-nb="1">+ Bilde</div></div></div>';
  // Prosjektnotater
  h+='<div class="kort2"><h3>Notater til prosjekt</h3>';
  N.forEach(function(n,i){
    h+='<div class="pnotat"><select data-np="'+i+'">'+pNavn().map(function(p){return '<option'+(p===n.p?' selected':'')+'>'+esc(p)+'</option>'}).join("")+'</select><textarea autocapitalize="sentences" data-nt="'+i+'" placeholder="Skriv notat om prosjektet …">'+esc(n.t)+'</textarea><div class="knapp2 r" data-nd="'+i+'" style="margin:0">'+(slettKlar==="n"+i?"Trykk igjen for å slette":"Slett notat")+'</div></div>';
  });
  h+='<div class="add2" data-nn="1">+ Notat</div><div class="lite">Prosjektnotater og bilder kan deles med sjef.</div></div>';
  // Privat
  h+='<div class="kort2"><h3>Felles dagsnotat</h3><textarea autocapitalize="sentences" id="fn" placeholder="Til dagen som helhet. Deles med sjef.">'+esc(FN)+'</textarea><div class="lite">Deles på prosjektene du har ført tid på denne dagen. Bilder merket «Felles» følger med.</div></div>';
  h+='<div class="kort2"><h3>Privat dagsnotat</h3><textarea autocapitalize="sentences" id="dn" placeholder="Bare for deg. Deles aldri. Bilder merket «Privat» hører hit.">'+esc(DN)+'</textarea></div>';
  h+='<div class="knapp2 r" data-sd="1">Slett dagen …</div>';
  document.getElementById("app").innerHTML=h;
  oppdaterSum();
  tegnArk();
  var fo=document.getElementById("fs");
  if(!fo){fo=document.createElement("div");fo.id="fs";document.body.appendChild(fo)}
  if(fs){fo.className="fso";fo.innerHTML=fsHtml()}else{fo.className="";fo.innerHTML=""}
  var tv1=document.getElementById("tlv");
  if(tv1){if(sl0!==null)tv1.scrollLeft=sl0;else{var T3=tider(),R3=tlRange(),px1=curPx(),ix=(sel>=0&&T3[sel])?sel:0;if(T3.length){var mid=fs?((T3[ix].f+T3[ix].t)/2-R3[0])*px1-tv1.clientWidth/2:(T3[0].f-R3[0])*px1-40;tv1.scrollLeft=Math.max(0,mid)}}}
  tlKey=nyKey;
}
function linjeEd(i){
  var l=L[i]||{p:sistP(),u:"",b:"",min:0};
  var h='<div class="ed"><label>Prosjekt</label>'+chips(pNavn(),l.p,"data-ep",'data-enyp="1"');
  if(nyP)h+='<input type="text" autocapitalize="sentences" id="nyp" placeholder="Navn på nytt prosjekt">';
  h+='<label>Underkategori</label>'+chips(underFor(l.p),l.u,"data-eu",'data-enyu="1"')+'<span class="ch'+(!l.u?' på':'')+'" data-eu="">Ingen</span>';
  if(nyU)h+='<input type="text" autocapitalize="sentences" id="nyu" placeholder="Ny underkategori, f.eks. Trekke">';
  var T2=tider(),x=T2[i]||{f:0,t:0};
  if(i>0&&T2[i-1]){var pv=L[i-1],px=T2[i-1];h+='<div class="nb"><span>Forrige: '+esc(pv.p)+(pv.u?' · '+esc(pv.u):'')+'</span><span>'+(px.ca?'ca. ':'')+fmtT(px.f)+'–'+fmtT(px.t)+'</span></div>';
    if(x.f>px.t)h+='<div class="nb gap" data-gap="p">Ledig '+tt(x.f-px.t)+' før · trykk for å fylle</div>';else if(x.f<px.t)h+='<div class="nb gap" style="color:#ff453a">Overlapper forrige med '+tt(px.t-x.f)+'</div>'}
  h+='<div class="tidg" style="margin-top:6px"><div><label>Fra</label><input type="time" id="lf" value="'+fmtT(x.f)+'"></div><div><label>Til</label><input type="time" id="lt" value="'+fmtT(x.t)+'"></div></div>';
  if(i<L.length-1&&T2[i+1]){var nv=L[i+1],nx=T2[i+1];
    if(nx.f>x.t)h+='<div class="nb gap" data-gap="n">Ledig '+tt(nx.f-x.t)+' etter · trykk for å fylle</div>';else if(nx.f<x.t)h+='<div class="nb gap" style="color:#ff453a">Overlapper neste med '+tt(x.t-nx.f)+'</div>';
    h+='<div class="nb"><span>Neste: '+esc(nv.p)+(nv.u?' · '+esc(nv.u):'')+'</span><span>'+(nx.ca?'ca. ':'')+fmtT(nx.f)+'–'+fmtT(nx.t)+'</span></div>'}
  h+='<div class="sp"><div class="kn" data-st="-5">−</div><b>'+tt(l.min)+'</b><div class="kn" data-st="5">+</div></div>';
  h+='<div style="text-align:center"><span class="ch" data-st="15">+15 min</span><span class="ch" data-st="60">+1 t</span><span class="ch" data-st="-15">−15 min</span><span class="ch" data-rest="1">Fyll resten</span></div>';
  h+='<label>Beskrivelse</label><input type="text" autocapitalize="sentences" id="eb" value="'+esc(l.b||"")+'" placeholder="f.eks. sy trekk">';
  h+='<div class="knapp2" data-ok="1">Ferdig</div>';
  if(i<L.length)h+='<div class="knapp2 r" data-ld="'+i+'">'+(slettKlar==="l"+i?"Trykk igjen for å slette":"Slett linjen")+'</div>';
  return h+'</div>';
}
function tegnArk(){
  var a=document.getElementById("ark"),h="";
  if(nb){
    h='<div class="ark"><h2><span>Nytt bilde</span><span style="color:var(--acc)" data-lukk="1">Lukk</span></h2><label class="lite">Hvem skal se bildet?</label>'+visChips(null,"","data-nbf","data-nbpv",nb.mode==="f",nb.mode==="p")+chips(pNavn(),nb.mode?"":nb.p,"data-nbp",'data-nbnyp="1"');
    if(nb.nyp)h+='<input type="text" autocapitalize="sentences" id="nbnyp" placeholder="Navn på nytt prosjekt" value="">';
    if(!nb.mode)h+='<label class="lite">Underkategori (valgfritt)</label>'+chips(underFor(nb.p),nb.u,"data-nbu")+'<span class="ch'+(!nb.u?' på':'')+'" data-nbu="">Ingen</span>';
    if(nb.antall)h+='<div class="lite" style="text-align:center;margin:4px 0 8px">'+nb.antall+' bilde'+(nb.antall>1?'r':'')+' lagt til. Ta flere, eller trykk Lukk.</div>';
    h+='<div class="knapp2" data-kam="kamera">Ta bilde</div><div class="knapp2" data-kam="bibl">Velg fra bibliotek</div><div class="lite" data-kamn="kamera" style="text-align:center;margin-top:10px;text-decoration:underline">Virker ikke kameraet? Bruk Scriptable-kameraet</div></div>';
  } else if(bOpen!==null&&B[bOpen]){
    var b=B[bOpen];
    h='<div class="ark"><h2><span>Bilde</span><span style="color:var(--acc)" data-lukk="1">Ferdig</span></h2><div class="stor" style="background-image:url('+(D.thumbs[b.id]?"'"+D.thumbs[b.id]+"'":"none")+')"></div>';
    h+='<label class="lite" style="margin-top:8px">Kommentar (f.eks. forklar teknikken)</label><textarea autocapitalize="sentences" id="bk" placeholder="Skriv kommentar til bildet …">'+esc(b.k||"")+'</textarea>';
    h+='<div class="knapp2" data-vis="1" style="margin:10px 0 6px">Vis i full størrelse</div><div class="knapp2" data-tegn="1" style="margin:0 0 10px">Tegn på bildet (pil, ring, penn)'+(b.t?' ✓':'')+'</div>';
    h+='<label class="lite">Hvem skal se bildet?</label>'+visChips(null,"","data-bf","data-bpv",!b.p&&b.f,!b.p&&!b.f)+chips(pNavn(),b.p,"data-bp");
    if(b.p)h+='<label class="lite">Underkategori</label>'+chips(underFor(b.p),b.u,"data-bu")+'<span class="ch'+(!b.u?' på':'')+'" data-bu="">Ingen</span>';
    var par=parAv(b);
    h+='<label class="lite">Før/etter</label>';
    if(par){h+='<div class="lr"><span>'+(b.fo?"Dette er etter-bildet.":"Dette er før-bildet.")+'<small>Hører sammen med '+esc(bLab(par))+'</small></span><span data-ufjern="1" style="color:#ff453a">Fjern par</span></div>'}
    else{
      var andre=[];B.forEach(function(x,j){if(j!==bOpen&&!x.fo&&!x.pf)andre.push(j)});
      if(!andre.length)h+='<div class="lite">Legg til et bilde til for å lage et før/etter-par.</div>';
      else{
        h+='<span class="ch'+(pr==="f"?' på':'')+'" data-pr="f">Dette er før-bildet</span><span class="ch'+(pr==="e"?' på':'')+'" data-pr="e">Dette er etter-bildet</span>';
        if(pr){h+='<div class="lite">Trykk på bildet det hører sammen med</div><div class="gr">';andre.forEach(function(j){h+='<div class="th" data-pa="'+j+'" style="background-image:url('+(D.thumbs[B[j].id]?"\'"+D.thumbs[B[j].id]+"\'":"none")+')"><span>'+esc(bLab(B[j]))+'</span></div>'});h+='</div>'}
      }
    }
    h+='<div class="knapp2 r" data-bd="1">'+(slettKlar==="b"?"Trykk igjen for å slette bildet":"Slett bilde")+'</div></div>';
  }
  a.innerHTML=h;
}
function tid(v){return v&&tilMin(v)!==null?v:null}
document.addEventListener("click",function(e){
  var t=e.target.closest("[data-l],[data-tl],[data-e],[data-ny],[data-ok],[data-ep],[data-eu],[data-enyp],[data-enyu],[data-st],[data-rest],[data-ld],[data-b],[data-nb],[data-nn],[data-nd],[data-sd],[data-lukk],[data-fixo],[data-gap],[data-bx],[data-tled],[data-fs],[data-fsz],[data-fsr],[data-fsx],[data-nudge],[data-bp],[data-bu],[data-bd],[data-vis],[data-nbp],[data-nbu],[data-nbnyp],[data-kam],[data-kamn],[data-bf],[data-bpv],[data-nbf],[data-nbpv],[data-tegn],[data-pr],[data-pa],[data-ufjern]");
  if(!t)return;
  var d=t.dataset, l=ed>=0?(L[ed]||null):null;
  if(d.l!==undefined){T.lunsj=+d.l}
  else if(d.tl!==undefined){T.start=null;T.slutt=null;T.lunsj=null;handling("tilbake");return}
  else if(d.e!==undefined){ed=(ed===+d.e)?-1:+d.e;nyP=false;nyU=false;slettKlar=""}
  else if(d.ny!==undefined){L.push({p:sistP(),u:"",b:"",min:0});ed=L.length-1;nyP=false;nyU=false;slettKlar="";
    L[ed].min=Math.max(0,total()-fordelt(ed))||15;mat(ed)}
  else if(d.ok!==undefined){if(l&&l.min<=0)L.splice(ed,1);ed=-1;nyP=false;nyU=false}
  else if(d.ep!==undefined&&l){l.p=d.ep;if(underFor(l.p).indexOf(l.u)<0)l.u=""}
  else if(d.eu!==undefined&&l){l.u=d.eu}
  else if(d.enyp!==undefined){nyP=!nyP}
  else if(d.enyu!==undefined){nyU=!nyU}
  else if(d.st!==undefined&&l){var xs=tider()[ed];settTid(ed,xs.f,Math.min(1439,xs.f+Math.max(0,l.min+ +d.st)))}
  else if(d.rest!==undefined&&l){var xr=tider()[ed];settTid(ed,xr.f,Math.min(1439,xr.f+Math.max(0,total()-fordelt(ed))))}
  else if(d.bx!==undefined){if(sel!==+d.bx){sel=+d.bx}else return}
  else if(d.tled!==undefined&&sel>=0){ed=sel;fs=false;nyP=false;nyU=false;slettKlar=""}
  else if(d.fs!==undefined){fs=true}
  else if(d.fsx!==undefined){fs=false}
  else if(d.fsz!==undefined){zi=Math.max(0,Math.min(PXF.length-1,zi+ +d.fsz))}
  else if(d.fsr!==undefined){rot=!rot}
  else if(d.nudge!==undefined&&sel===-2){var lq3=lunsjPos();if(lq3){drag={lun:true,mode:d.nudge.charAt(0),f:lq3.f,t:lq3.t,px:2,rot:false};applyDrag(+d.nudge.slice(1));drag=null}}
  else if(d.nudge!==undefined&&sel>=0){var T9=tider();if(T9[sel]){drag={i:sel,mode:d.nudge.charAt(0),f:T9[sel].f,t:T9[sel].t,T2:T9,snap:JSON.parse(JSON.stringify(L)),px:2,rot:false};applyDrag(+d.nudge.slice(1));drag=null}}
  else if(d.fixo!==undefined){fiksOvl();render();lagre()}
  else if(d.gap!==undefined&&l){var tg=tider(),xg=tg[ed];if(d.gap==="p"&&tg[ed-1])settTid(ed,tg[ed-1].t,xg.t);else if(d.gap==="n"&&tg[ed+1])settTid(ed,xg.f,tg[ed+1].f)}
  else if(d.ld!==undefined){if(slettKlar==="l"+d.ld){L.splice(+d.ld,1);ed=-1;slettKlar=""}else{slettKlar="l"+d.ld;render();return}}
  else if(d.b!==undefined){bOpen=+d.b;slettKlar=""}
  else if(d.nb!==undefined){nb={p:sistP(),u:"",nyp:false,mode:""}}
  else if(d.nn!==undefined){N.push({id:"n"+Date.now().toString(36),p:sistP(),t:""})}
  else if(d.nd!==undefined){if(slettKlar==="n"+d.nd){N.splice(+d.nd,1);slettKlar=""}else{slettKlar="n"+d.nd;render();return}}
  else if(d.sd!==undefined){handling("slettdag");return}
  else if(d.lukk!==undefined){nb=null;bOpen=null;slettKlar=""}
  else if(d.bp!==undefined&&bOpen!==null){pr="";B[bOpen].p=d.bp;B[bOpen].f=false;if(underFor(d.bp).indexOf(B[bOpen].u)<0)B[bOpen].u=""}
  else if(d.bf!==undefined&&bOpen!==null){B[bOpen].p="";B[bOpen].u="";B[bOpen].f=true}
  else if(d.bpv!==undefined&&bOpen!==null){B[bOpen].p="";B[bOpen].u="";B[bOpen].f=false}
  else if(d.bu!==undefined&&bOpen!==null){B[bOpen].u=d.bu}
  else if(d.vis!==undefined&&bOpen!==null){handling("stor",{id:B[bOpen].id});return}
  else if(d.tegn!==undefined&&bOpen!==null){handling("tegn",{id:B[bOpen].id});return}
  else if(d.pr!==undefined){pr=(pr===d.pr)?"":d.pr}
  else if(d.pa!==undefined&&bOpen!==null&&pr){var me=B[bOpen],o=B[+d.pa];if(pr==="f"){me.pf=o.id;o.fo=me.id}else{me.fo=o.id;o.pf=me.id}pr=""}
  else if(d.ufjern!==undefined&&bOpen!==null){var pp=parAv(B[bOpen]);if(pp){delete pp.fo;delete pp.pf}delete B[bOpen].fo;delete B[bOpen].pf}
  else if(d.bd!==undefined&&bOpen!==null){if(slettKlar==="b"){var pd=parAv(B[bOpen]);if(pd){delete pd.fo;delete pd.pf}B.splice(bOpen,1);bOpen=null;slettKlar=""}else{slettKlar="b";render();return}}
  else if(d.nbp!==undefined&&nb){nb.p=d.nbp;nb.u="";nb.mode=""}
  else if(d.nbf!==undefined&&nb){nb.mode="f"}
  else if(d.nbpv!==undefined&&nb){nb.mode="p"}
  else if(d.nbu!==undefined&&nb){nb.u=d.nbu}
  else if(d.nbnyp!==undefined&&nb){nb.nyp=!nb.nyp}
  else if((d.kam!==undefined||d.kamn!==undefined)&&nb){
    var np=document.getElementById("nbnyp");var p=nb.p;
    if(np&&np.value.trim()){p=np.value.trim();leggP(p)}
    var meta=nb.mode?{p:"",u:"",f:nb.mode==="f"}:{p:p,u:nb.u||"",f:false};
    if(!nb.mode&&!p){alert("Velg prosjekt, Felles eller Privat først");return}
    if(d.kamn!==undefined){meta.kilde=d.kamn;handling("bilde",meta);return}
    velgBilder(d.kam==="bibl"?"bibl":"kamera",function(ut){
      ut.forEach(function(o){D.thumbs[o.id]="data:image/jpeg;base64,"+o.tum;B.push({id:o.id,p:meta.p,u:meta.u,k:"",f:meta.f,fo:"",pf:""})});
      nb.antall=(nb.antall||0)+ut.length;render();handling("bilder",{n:ut.length})});
    return}
  render();lagre();
});
document.addEventListener("pointerdown",function(e){
  var b=e.target.closest(".bx.sel");if(!b)return;
  var rn=rotNå(),r=b.getBoundingClientRect(),x=rn?e.clientY-r.top:e.clientX-r.left,w=rn?r.height:r.width,z=Math.min(22,w/3);
  var T2=tider(),i=+b.dataset.bx;
  if(i===-2){var lq2=lunsjPos();if(!lq2)return;
    drag={lun:true,mode:x<z?"l":x>w-z?"r":"m",x0:rn?e.clientY:e.clientX,f:lq2.f,t:lq2.t,moved:false,px:curPx(),rot:rn};
    try{b.setPointerCapture(e.pointerId)}catch(_){}return}
  if(!T2[i])return;
  drag={i:i,mode:x<z?"l":x>w-z?"r":"m",x0:rn?e.clientY:e.clientX,f:T2[i].f,t:T2[i].t,T2:T2,snap:JSON.parse(JSON.stringify(L)),moved:false,px:curPx(),rot:rn};
  try{b.setPointerCapture(e.pointerId)}catch(_){}
});
function applyDrag(dm){
  if(drag.lun){var f0=drag.f,t0=drag.t,llo=0,lhi=1439;
    tider().forEach(function(x){if(x.t<=drag.f)llo=Math.max(llo,x.t);else if(x.f>=drag.t)lhi=Math.min(lhi,x.f)});if(drag.mode==="l")f0+=dm;else if(drag.mode==="r")t0+=dm;else{f0+=dm;t0+=dm}
    if(drag.mode==="m"){var ln=drag.t-drag.f;if(f0<0){f0=0;t0=ln}if(t0>1439){t0=1439;f0=t0-ln}}
    else{if(drag.mode==="l"&&f0>t0-5)f0=t0-5;if(drag.mode==="r"&&t0<f0+5)t0=f0+5}
    if(f0<llo){if(drag.mode==="m")t0+=llo-f0;f0=llo}if(t0>lhi){if(drag.mode==="m")f0-=t0-lhi;t0=lhi}
    if(t0<f0+5||f0<llo)return;
    setLunsj(f0,t0);if(drag.moved===undefined){render();lagre()}else posTl();return}
  var i=drag.i,T2=drag.T2,f=drag.f,t=drag.t,minF=0,maxT=1439;
  if(drag.mode==="l")f+=dm;else if(drag.mode==="r")t+=dm;else{f+=dm;t+=dm}
  var gr=grense(i,T2);minF=gr.lo;maxT=gr.hi;
  if(drag.mode==="m"){var len=drag.t-drag.f;if(f<minF){f=minF;t=f+len}if(t>maxT){t=maxT;f=t-len}}
  else{f=Math.max(minF,f);t=Math.min(maxT,t);if(drag.mode==="l"&&f>t-5)f=t-5;if(drag.mode==="r"&&t<f+5)t=f+5}
  L.splice(0,L.length);drag.snap.forEach(function(x){L.push(JSON.parse(JSON.stringify(x)))});
  settTid(i,f,t);
  if(drag.moved===undefined){render();lagre()}else posTl();
}
document.addEventListener("pointermove",function(e){
  if(!drag||drag.moved===undefined)return;e.preventDefault();
  var dm=Math.round(((drag.rot?e.clientY:e.clientX)-drag.x0)/drag.px/5)*5;if(dm===0&&!drag.moved)return;drag.moved=true;
  applyDrag(dm);
},{passive:false});
function slippDrag(){if(!drag)return;var m=drag.moved;drag=null;if(m){render();lagre()}}
document.addEventListener("pointerup",slippDrag);
document.addEventListener("pointercancel",slippDrag);
window.addEventListener("resize",function(){if(fs)render()});
document.addEventListener("change",function(e){
  var t=e.target;
  if(t.id==="ts"){T.start=tid(t.value);render();lagre()}
  else if(t.id==="tu"){T.slutt=tid(t.value);render();lagre()}
  else if((t.id==="lf"||t.id==="lt")&&ed>=0&&L[ed]){var xe=tider()[ed],nf=t.id==="lf"?tilMin(t.value):xe.f,nt=t.id==="lt"?tilMin(t.value):xe.t;
    if(nf!==null&&nt!==null&&nt>nf){settTid(ed,nf,nt)}render();lagre()}
  else if(t.dataset.np!==undefined){N[+t.dataset.np].p=t.value;lagre()}
  else if(t.id==="nyp"&&ed>=0){var v=t.value.trim();if(v){leggP(v);L[ed].p=v;L[ed].u="";nyP=false;render();lagre()}}
  else if(t.id==="nyu"&&ed>=0){var u=t.value.trim();if(u){leggU(L[ed].p,u);L[ed].u=u;nyU=false;render();lagre()}}
});
document.addEventListener("input",function(e){
  var t=e.target;
  if(t.id==="dn"){DN=t.value;lagre()}
  else if(t.id==="fn"){FN=t.value;lagre()}
  else if(t.dataset.nt!==undefined){N[+t.dataset.nt].t=t.value;lagre()}
  else if(t.id==="eb"&&ed>=0&&L[ed]){L[ed].b=t.value;lagre()}
  else if(t.id==="bk"&&bOpen!==null&&B[bOpen]){B[bOpen].k=t.value;lagre()}
});
render();
if(Y0)window.scrollTo(0,Y0);
</script></body></html>`;
}

// Åpner dagssiden. init (for tidslinjedager): {start, slutt, lunsj, total} slik tidslinjen har dem. etter() kalles etter hver lagring.
async function dagsside(sted, nøk, initFn, etter) {
  const dato = datoFraNøkkel(nøk);
  const tittel = `${["Søndag", "Mandag", "Tirsdag", "Onsdag", "Torsdag", "Fredag", "Lørdag"][dato.getDay()]} ${dato.getDate()}. ${["jan", "feb", "mar", "apr", "mai", "jun", "jul", "aug", "sep", "okt", "nov", "des"][dato.getMonth()]}`;
  const std = init => {
    if (init) return { start: init.start || "", slutt: init.slutt || "", lunsj: init.lunsj == null ? 30 : init.lunsj, total: init.total || 0 };
    return { start: "", slutt: "", lunsj: 30, total: 0 };
  };
  const bygg = (y, åpne) => {
    const init = initFn ? initFn() : null;
    const reg = hentReg(sted, nøk);
    const n = hentNotat(sted, nøk);
    const prosj = lastMan().prosjekter.filter(x => !x.ferdig || reg.linjer.some(l => l.p === x.navn) || n.bilder.some(b => b.p === x.navn));
    const D = {
      tittel,
      sted,
      harTl: !!init,
      std: std(init),
      tider: { start: reg.start || null, slutt: reg.slutt || null, lunsj: reg.lunsj, lunsjFra: reg.lunsjFra || null },
      linjer: reg.linjer.map(l => Object.assign({}, l)),
      prosjekter: prosj.map(x => ({ navn: x.navn, under: Array.isArray(x.under) ? x.under.slice() : [] })).sort((a, b) => (a.navn < b.navn ? -1 : 1)),
      bilder: n.bilder.map(b => ({ id: b.id, p: b.p || "", u: b.u || "", k: b.k || "", f: !!b.f && !b.p, fo: b.fo || "", pf: b.pf || "" })),
      pnotater: n.pnotater.map(t => ({ id: t.id, p: t.p, t: t.t })),
      dagnotat: n.tekst || "",
      felles: n.felles || "",
      thumbs: {},
      farger: {},
      aktiv: null,
      sistP: (lastMan().siste && lastMan().siste.p) || "",
      åpne: åpne === undefined ? null : åpne,
    };
    prosj.concat(reg.linjer.map(l => ({ navn: l.p }))).forEach(x => x.navn && (D.farger[x.navn] = prosjektFarge(x.navn)));
    const ak0 = lastMan().aktiv;
    if (ak0 && ak0.nøk === nøk && ak0.sted === sted) D.aktiv = { p: ak0.p, u: ak0.u || "", fra: hm(new Date(ak0.fra)), nå: hm(new Date()) };
    if (!D.std.total && !init) {
      const a = tilMin(reg.start);
      const b = tilMin(reg.slutt);
      D.std.total = a !== null && b !== null && b > a ? b - a - (reg.lunsj || 0) : 0;
    }
    n.bilder.forEach(b => {
      try {
        D.thumbs[b.id] = "data:image/jpeg;base64," + fm.read(bildeSti(b.id, true)).toBase64String();
      } catch (e) {}
    });
    return byggDagsHtml(D, y);
  };
  const lagreTilstand = s => {
    try {
      const reg = hentReg(sted, nøk);
      const ok = v => (v && tilMin(v) !== null ? v : "");
      const t = s.tider || {};
      reg.start = ok(t.start);
      reg.slutt = ok(t.slutt);
      reg.lunsjFra = ok(t.lunsjFra);
      reg.lunsj = t.lunsj === null || t.lunsj === undefined ? null : Math.max(0, Math.round(+t.lunsj) || 0);
      reg.linjer = (s.linjer || [])
        .map(l => Object.assign({}, l, { p: String(l.p || "").trim(), u: String(l.u || "").trim(), b: String(l.b || "").trim(), min: Math.round(+l.min) || 0 }))
        .filter(l => l.p && l.min > 0);
      const gml = hentNotat(sted, nøk);
      const bilder = (s.bilder || []).filter(b => b && b.id).map(b => {
          const p = String(b.p || "").trim();
          const o = { id: b.id, p, u: p ? String(b.u || "").trim() : "", k: String(b.k || "").trim() };
          if (!p && b.f) o.f = true;
          if (b.fo) o.fo = b.fo;
          if (b.pf) o.pf = b.pf;
          const g = gml.bilder.find(x => x.id === b.id);
          if (g && g.t) o.t = g.t;
          o.r = (g && g.r) || 0;
          if (g && (g.fo || "") !== (o.fo || "") || g && (g.pf || "") !== (o.pf || "")) o.r++;
          return o;
        });
      bilder.forEach(b => {
        if (b.fo && !bilder.some(x => x.id === b.fo && x.pf === b.id)) delete b.fo;
        if (b.pf && !bilder.some(x => x.id === b.pf && x.fo === b.id)) delete b.pf;
      });
      gml.bilder.forEach(b => {
        if (!bilder.some(x => x.id === b.id)) fjernBildefiler(b.id);
      });
      const pnotater = (s.pnotater || []).filter(x => x && String(x.t || "").trim()).map(x => ({ id: x.id, p: x.p, t: String(x.t).trim() }));
      // Prosjekter og underkategorier som er brukt huskes (uten å endre «samme som sist»)
      const m = lastMan();
      const siste = m.siste;
      const bruk = (p, u) => p && noterProsjekt(p, u || "");
      reg.linjer.forEach(l => bruk(l.p, l.u));
      bilder.forEach(b => bruk(b.p, b.u));
      pnotater.forEach(x => bruk(x.p, ""));
      m.siste = siste;
      settReg(sted, nøk, reg);
      settNotat(sted, nøk, { tekst: String(s.dagnotat || "").trim(), felles: String(s.felles || "").trim(), bilder, pnotater });
      if (etter) etter();
      return true;
    } catch (e) {
      dbg("dagsside: lagring feilet: " + (e && e.message ? e.message : e));
      return e;
    }
  };
  const wv = new WebView();
  const kø = [];
  let opptatt = false;
  const behandle = async t => {
    const o = t.d;
    const r = lagreTilstand(o);
    if (r !== true) {
      await melding("Kunne ikke lagre", String(r && r.message ? r.message : r));
      return;
    }
    try {
      await wv.evaluateJavaScript("window.__lagret&&window.__lagret()");
    } catch (e) {}
    if (t.type === "lagre") return;
    if (t.type === "bilder") {
      await hentNyeBilder(wv);
      return;
    }
    if (t.type === "tilbake") {
      await wv.loadHTML(bygg(t.y));
      return;
    }
    if (t.type === "stor") {
      const b = hentNotat(sted, nøk).bilder.find(x => x.id === o.x.id);
      if (b) await QuickLook.present(bildeSti(b.id, false), false);
    } else if (t.type === "tegn") {
      await tegneBilde(sted, nøk, o.x.id);
      await wv.loadHTML(bygg(t.y, hentNotat(sted, nøk).bilder.findIndex(b => b.id === o.x.id)));
    } else if (t.type === "bilde") {
      const pu = { p: o.x.p, u: o.x.u || "", f: !!o.x.f };
      const id = await leggTilBildeMed(sted, nøk, o.x.kilde, pu);
      await wv.loadHTML(bygg(t.y, id ? hentNotat(sted, nøk).bilder.findIndex(b => b.id === id) : undefined));
    } else if (t.type === "slettdag") {
      await slettDag(sted, nøk, false);
      if (etter) etter();
      await wv.loadHTML(bygg(0));
    }
  };
  const tøm = async () => {
    if (opptatt) return;
    opptatt = true;
    try {
      while (kø.length) {
        // flere lagringer på rad: bare den siste teller
        const t = kø.shift();
        if (t.type === "lagre" && kø.length && kø[0].type === "lagre") continue;
        await behandle(t);
      }
    } catch (e) {
      dbg("dagsside-feil: " + (e && e.message ? e.message : e));
    }
    opptatt = false;
  };
  wv.shouldAllowRequest = req => {
    const u = String(req.url);
    if (u.indexOf("tidpaasted://") !== 0) return true;
    const mt = /^tidpaasted:\/\/(\w+)/.exec(u);
    const q = k => {
      const r = new RegExp("[?&]" + k + "=([^&]*)").exec(u);
      return r ? r[1] : "";
    };
    if (!mt) return false;
    let d = null;
    try {
      d = JSON.parse(decodeURIComponent(q("d")));
    } catch (e) {
      dbg("dagsside: ugyldig melding " + mt[1]);
      return false;
    }
    const y = parseInt(q("y"), 10) || 0;
    kø.push({ type: mt[1], d, y });
    if (typeof Timer !== "undefined") Timer.schedule(30, false, tøm);
    return false;
  };
  await wv.loadHTML(bygg(0));
  await presenterVV(wv);
  // siste ventende lagring
  await tøm();
}

// ===== Tegning på bilder og før/etter-par =====
const bildeOrig = id => fm.joinPath(NOTATDIR(), id + "_o.jpg");
function fjernBildefiler(id) {
  ["", "_t", "_o", "_c"].forEach(s => {
    try {
      fm.remove(fm.joinPath(NOTATDIR(), id + s + ".jpg"));
    } catch (e) {}
  });
}

// Tegner streker (normaliserte koordinater) på et bilde. Streker: {t:"p"|"a"|"o", c, w, p:[x,y,...]}
function tegnPåBilde(img, streker) {
  const W = img.size.width;
  const H = img.size.height;
  const dc = new DrawContext();
  dc.size = new Size(W, H);
  dc.respectScreenScale = false;
  dc.opaque = true;
  dc.drawImageInRect(img, new Rect(0, 0, W, H));
  streker.forEach(s => {
    const P = s.p || [];
    if (P.length < 2) return;
    const pt = i => new Point(P[i] * W, P[i + 1] * H);
    const path = new Path();
    if (s.t === "p") {
      path.move(pt(0));
      if (P.length === 2) path.addLine(new Point(P[0] * W + 0.5, P[1] * H));
      for (let i = 2; i < P.length; i += 2) path.addLine(pt(i));
    } else if (s.t === "a" && P.length >= 4) {
      const x1 = P[0] * W, y1 = P[1] * H, x2 = P[2] * W, y2 = P[3] * H;
      const a = Math.atan2(y2 - y1, x2 - x1);
      const L = Math.max(s.w * W * 5, 0.03 * W);
      path.move(new Point(x1, y1));
      path.addLine(new Point(x2, y2));
      [-0.5, 0.5].forEach(d => {
        path.move(new Point(x2, y2));
        path.addLine(new Point(x2 - L * Math.cos(a + d), y2 - L * Math.sin(a + d)));
      });
    } else if (s.t === "o" && P.length >= 4) {
      const x = Math.min(P[0], P[2]) * W, y = Math.min(P[1], P[3]) * H;
      path.addEllipse(new Rect(x, y, Math.abs(P[2] - P[0]) * W, Math.abs(P[3] - P[1]) * H));
    } else return;
    dc.setStrokeColor(new Color(s.c || "#ff3b30"));
    dc.setLineWidth(Math.max(2, (s.w || 0.008) * W));
    dc.addPath(path);
    dc.strokePath();
  });
  return dc.getImage();
}

// Før/etter-bilde side om side. b er etter-bildet (b.fo = id til før-bildet). Gir sti til filen som brukes i rapporter og deling.
function bildeUtSti(b, liste) {
  const f = b.fo ? (liste || []).find(x => x.id === b.fo) : null;
  if (!f) return bildeSti(b.id, false);
  try {
    const A = Image.fromData(fm.read(bildeSti(f.id, false)));
    const E = Image.fromData(fm.read(bildeSti(b.id, false)));
    const celle = 600, bar = 56, gap = 12;
    const W = celle * 2 + gap;
    const H = celle + bar;
    const dc = new DrawContext();
    dc.size = new Size(W, H);
    dc.respectScreenScale = false;
    dc.opaque = true;
    dc.setFillColor(Color.white());
    dc.fillRect(new Rect(0, 0, W, H));
    const sett = (img, x, tekst) => {
      const f2 = Math.min(celle / img.size.width, celle / img.size.height);
      const w = img.size.width * f2;
      const h = img.size.height * f2;
      dc.drawImageInRect(img, new Rect(x + (celle - w) / 2, bar + (celle - h) / 2, w, h));
      dc.setFont(Font.boldSystemFont(34));
      dc.setTextColor(Color.black());
      dc.drawTextInRect(tekst, new Rect(x + 8, 8, celle - 16, bar - 10));
    };
    sett(A, 0, "Før");
    sett(E, celle + gap, "Etter");
    const sti = bildeSti(b.id + "_c", false);
    fm.write(sti, Data.fromJPEG(dc.getImage(), 0.8));
    return sti;
  } catch (e) {
    dbg("kompositt feilet: " + (e && e.message ? e.message : e));
    return bildeSti(b.id, false);
  }
}
// Bilder som skal med i rapporter og deling: ikke før-bilder (de ligger i etter-bildet)
const bildeFilterUtenFør = b => !b.pf;

const TEGNE_CSS = `
body.tg{background:#000;color:#fff;margin:0;-webkit-user-select:none;user-select:none}
.tg .bar{position:relative;z-index:5;background:#1c1c1e;padding:104px 10px 10px 10px;display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.tg .kn{padding:7px 12px;border-radius:12px;background:#3a3a3c;font-size:15px}
.tg .kn.på{background:#0a84ff}
.tg .f{width:30px;height:30px;border-radius:50%;border:3px solid #3a3a3c}
.tg .f.på{border-color:#fff}
.tg .hint{width:100%;font-size:12px;color:#aaa}
.tg canvas{width:100%;height:auto;display:block;touch-action:none}
`;
function byggTegneHtml(D) {
  const data = JSON.stringify(D).replace(/</g, "\\u003c");
  return String.raw`<!doctype html><html lang="nb"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><style>
${TEGNE_CSS}
</style></head><body class="tg"><div class="bar" id="bar"></div><canvas id="cv"></canvas>
<script>
var D = ${data};
var S = D.strokes || [], verk = "p", farge = "#ff3b30", tykk = 0.008, akt = null, W = 0, H = 0, im = new Image(), tim = null, cv = document.getElementById("cv"), ctx = cv.getContext("2d");
var FARGER = ["#ff3b30","#ffd60a","#ffffff","#000000","#30d158"];
var TYKK = [[0.004,"Tynn"],[0.008,"Middels"],[0.014,"Tykk"]];
function nav(u){(window.__nav||function(x){location.href=x})(u)}
function lagre(){clearTimeout(tim);tim=setTimeout(function(){nav("tidpaasted://tegn?d="+encodeURIComponent(JSON.stringify({s:S}))+"&t="+Date.now())},150)}
function strek(s){
  var P=s.p;if(!P||P.length<2)return;
  ctx.strokeStyle=s.c;ctx.lineWidth=Math.max(2,s.w*W);ctx.lineCap="round";ctx.lineJoin="round";ctx.beginPath();
  if(s.t==="p"){ctx.moveTo(P[0]*W,P[1]*H);if(P.length===2)ctx.lineTo(P[0]*W+0.5,P[1]*H);for(var i=2;i<P.length;i+=2)ctx.lineTo(P[i]*W,P[i+1]*H)}
  else if(s.t==="a"&&P.length>=4){var x1=P[0]*W,y1=P[1]*H,x2=P[2]*W,y2=P[3]*H,a=Math.atan2(y2-y1,x2-x1),L=Math.max(s.w*W*5,0.03*W);
    ctx.moveTo(x1,y1);ctx.lineTo(x2,y2);[-0.5,0.5].forEach(function(d){ctx.moveTo(x2,y2);ctx.lineTo(x2-L*Math.cos(a+d),y2-L*Math.sin(a+d))})}
  else if(s.t==="o"&&P.length>=4){var x=Math.min(P[0],P[2])*W,y=Math.min(P[1],P[3])*H,w=Math.abs(P[2]-P[0])*W,h=Math.abs(P[3]-P[1])*H;ctx.ellipse(x+w/2,y+h/2,Math.max(1,w/2),Math.max(1,h/2),0,0,Math.PI*2)}
  ctx.stroke();
}
function tegn(){ctx.drawImage(im,0,0,W,H);S.forEach(strek);if(akt)strek(akt)}
function bar(){
  var h="";
  [["p","Penn"],["a","Pil"],["o","Ring"]].forEach(function(v){h+='<span class="kn'+(verk===v[0]?' på':'')+'" data-v="'+v[0]+'">'+v[1]+'</span>'});
  FARGER.forEach(function(c){h+='<span class="f'+(farge===c?' på':'')+'" data-f="'+c+'" style="background:'+c+'"></span>'});
  TYKK.forEach(function(t){h+='<span class="kn'+(tykk===t[0]?' på':'')+'" data-t="'+t[0]+'">'+t[1]+'</span>'});
  h+='<span class="kn" data-angre="1">Angre</span><span class="kn" data-tom="1">Tøm</span><div class="hint">Tegningen lagres automatisk. Lukk siden når du er ferdig.</div>';
  document.getElementById("bar").innerHTML=h;
}
function pt(e){var r=cv.getBoundingClientRect();return [Math.round((e.clientX-r.left)/r.width*1000)/1000,Math.round((e.clientY-r.top)/r.height*1000)/1000]}
cv.addEventListener("pointerdown",function(e){e.preventDefault();cv.setPointerCapture(e.pointerId);var p=pt(e);akt={t:verk,c:farge,w:tykk,p:verk==="p"?[p[0],p[1]]:[p[0],p[1],p[0],p[1]]};tegn()});
cv.addEventListener("pointermove",function(e){
  if(!akt)return;e.preventDefault();var p=pt(e);
  if(akt.t==="p"){var n=akt.p.length,dx=(p[0]-akt.p[n-2])*W,dy=(p[1]-akt.p[n-1])*H;if(dx*dx+dy*dy>25)akt.p.push(p[0],p[1])}
  else{akt.p[2]=p[0];akt.p[3]=p[1]}
  tegn();
});
function slipp(e){if(!akt)return;var s=akt;akt=null;if(s.t==="p"||Math.abs(s.p[2]-s.p[0])+Math.abs(s.p[3]-s.p[1])>0.01)S.push(s);tegn();lagre()}
cv.addEventListener("pointerup",slipp);cv.addEventListener("pointercancel",slipp);
document.addEventListener("click",function(e){
  var t=e.target.closest("[data-v],[data-f],[data-t],[data-angre],[data-tom]");if(!t)return;var d=t.dataset;
  if(d.v)verk=d.v;else if(d.f)farge=d.f;else if(d.t)tykk=+d.t;
  else if(d.angre!==undefined){S.pop();tegn();lagre()}
  else if(d.tom!==undefined){S=[];tegn();lagre()}
  bar();
});
im.onload=function(){W=im.naturalWidth;H=im.naturalHeight;cv.width=W;cv.height=H;tegn()};
im.src=D.img;bar();
</script></body></html>`;
}

// Åpner tegneside for ett bilde. Tegningen bakes inn i bildet; originalen beholdes og tegningen kan endres senere.
function bilderKontekst(sted, nøk, ordreId) {
  if (ordreId) {
    const o = hentOrdre(ordreId);
    return o ? { liste: o.bilder, lagre: () => lagreOrdre(o) } : null;
  }
  const n = hentNotat(sted, nøk);
  return { liste: n.bilder, lagre: () => settNotat(sted, nøk, n) };
}
async function tegneBilde(sted, nøk, id, ordreId) {
  const k1 = bilderKontekst(sted, nøk, ordreId);
  const e = k1 && k1.liste.find(b => b.id === id);
  if (!e) return false;
  const orig = bildeOrig(id);
  if (!fm.fileExists(orig)) fm.write(orig, fm.read(bildeSti(id, false)));
  const img = "data:image/jpeg;base64," + fm.read(orig).toBase64String();
  let sist = null;
  const wv = new WebView();
  wv.shouldAllowRequest = req => {
    const u = String(req.url);
    if (u.indexOf("tidpaasted://tegn") !== 0) return true;
    const m = /[?&]d=([^&]*)/.exec(u);
    try {
      const d = JSON.parse(decodeURIComponent(m ? m[1] : ""));
      if (Array.isArray(d.s)) sist = d.s;
    } catch (x) {
      dbg("tegn: ugyldig melding");
    }
    return false;
  };
  await wv.loadHTML(byggTegneHtml({ img, strokes: Array.isArray(e.t) ? e.t : [] }));
  await presenterVV(wv);
  if (sist === null) return false;
  const bilde = Image.fromData(fm.read(orig));
  const ut = sist.length ? tegnPåBilde(bilde, sist) : bilde;
  fm.write(bildeSti(id, false), Data.fromJPEG(ut, 0.85));
  fm.write(bildeSti(id, true), Data.fromJPEG(skalerBilde(ut, 360), 0.7));
  tumCache[id] = undefined;
  const k2 = bilderKontekst(sted, nøk, ordreId);
  const e2 = k2 && k2.liste.find(b => b.id === id);
  if (!e2) return false;
  if (sist.length) e2.t = sist;
  else delete e2.t;
  e2.r = (e2.r || 0) + 1;
  // partneren i et før/etter-par må også sendes på nytt
  const partner = k2.liste.find(b => b.id === (e2.fo || e2.pf));
  if (partner) partner.r = (partner.r || 0) + 1;
  k2.lagre();
  return true;
}

// ===== Søk: notater, bilder, kunder/prosjekter og steder =====
const STEDIDX = () => fm.joinPath(NOTATDIR(), "stedsindeks.json");
let stedsindeks = null;
function lastStedsindeks() {
  if (stedsindeks) return stedsindeks;
  stedsindeks = {};
  try {
    if (fm.fileExists(STEDIDX())) {
      const o = JSON.parse(fm.readString(STEDIDX()));
      if (o && typeof o === "object" && !Array.isArray(o)) stedsindeks = o;
    }
  } catch (e) {}
  return stedsindeks;
}
// Husker hvilke steder (navn og adresse) du var på hver dag, så de kan søkes opp senere
async function oppdaterStedsindeks(rå, innst, sted) {
  try {
    const idx = lastStedsindeks();
    let endret = false;
    for (const d of rå) {
      const st = [...(d.før ? d.før.steder : [])];
      d.hull.forEach(h => h.steder.forEach(s => st.push(s)));
      const navn = [];
      for (const s of st) {
        const a = await navnFor(s.loc, innst);
        const b = await adresseFor(s.loc);
        [a, b].forEach(x => {
          if (x && x !== "hjemme" && !/^-?\d+\.\d+,-?\d+\.\d+$/.test(x) && !navn.includes(x)) navn.push(x);
        });
      }
      const k = `${sted}|${d.nøkkel}`;
      if (JSON.stringify(idx[k] || []) !== JSON.stringify(navn)) {
        if (navn.length) idx[k] = navn;
        else delete idx[k];
        endret = true;
      }
    }
    if (endret) {
      if (!fm.fileExists(NOTATDIR())) fm.createDirectory(NOTATDIR(), true);
      fm.writeString(STEDIDX(), JSON.stringify(idx));
    }
  } catch (e) {
    dbg("stedsindeks feilet: " + (e && e.message ? e.message : e));
  }
}

// Alle dager med noe å søke i
function byggSøkDager() {
  const m = lastMan();
  const n = lastNotater();
  const si = lastStedsindeks();
  const sjef = lastSynk().notater || [];
  const nøkler = new Set([...Object.keys(m.dager || {}), ...Object.keys(n), ...Object.keys(si)]);
  const ut = [];
  nøkler.forEach(k => {
    const i = k.lastIndexOf("|");
    const sted = k.slice(0, i);
    const dag = k.slice(i + 1);
    const reg = (m.dager || {})[k] || { linjer: [] };
    const nt = hentNotat(sted, dag);
    const lin = (reg.linjer || []).map(l => ({ p: l.p, u: l.u || "", b: l.b || "", min: l.min || 0 }));
    const tekst = [];
    if (nt.tekst) tekst.push({ l: "Privat", t: nt.tekst });
    if (nt.felles) tekst.push({ l: "Felles", t: nt.felles });
    nt.pnotater.forEach(x => x.t && tekst.push({ l: x.p, t: x.t }));
    sjef.filter(x => x.dag === dag && x.tekst).forEach(x => tekst.push({ l: "Sjef" + (x.p ? " · " + x.p : ""), t: x.tekst }));
    const bilder = nt.bilder.map(b => ({ id: b.id, p: b.p || "", u: b.u || "", k: b.k || "", f: !!b.f }));
    const steder = si[k] || [];
    if (!lin.length && !tekst.length && !bilder.length && !steder.length) return;
    ut.push({ k, sted, dag, lin, tekst, bilder, steder });
  });
  ut.sort((a, b) => (a.dag < b.dag ? 1 : a.dag > b.dag ? -1 : 0));
  return ut;
}

const SØK_CSS = `
.sk h1{font-size:26px;margin:0 0 8px}
.sk input[type=search],.sk select{font:inherit;width:100%;padding:10px 12px;border:0;border-radius:12px;background:var(--kort);color:var(--fg);min-height:42px;-webkit-appearance:none}
.sk .rad{display:flex;gap:8px;margin:8px 0}
.sk .rad>*{flex:1;min-width:0}
.sk .ch{display:inline-block;padding:6px 11px;border-radius:14px;background:var(--kort);font-size:14px;margin:0 6px 6px 0}
.sk .ch.på{background:var(--acc2);color:var(--acc);font-weight:600}
.sk .oppsum{background:var(--kort);border-radius:14px;padding:12px;margin:8px 0}
.sk .oppsum b{font-size:18px}
.sk .oppsum small{color:var(--mut);display:block;margin-top:2px}
.sk .kn{display:inline-block;margin:8px 8px 0 0;padding:7px 12px;border-radius:12px;background:var(--acc2);color:var(--acc);font-weight:600;font-size:14px}
.sk .res{background:var(--kort);border-radius:14px;padding:12px;margin:0 0 10px}
.sk .res .t{display:flex;justify-content:space-between;font-weight:600}
.sk .res .p{color:var(--mut);font-size:13px;margin:2px 0 6px}
.sk .eks{margin:8px 0}.sk .eks .im{height:230px;border-radius:12px;background:var(--grå) center/cover no-repeat}.sk .eks .kt{font-size:14px;padding:8px 2px 2px}.sk .eks .kt small{display:block;font-size:12px;color:var(--mut);margin-top:2px}.sk .th.ex{outline:2px solid var(--acc)}
.sk .res .s{font-size:14px;margin:4px 0;white-space:pre-wrap;word-break:break-word}
.sk .res .s i{font-style:normal;color:var(--mut);font-size:12px;display:block}
.sk mark{background:#ffd60a55;color:inherit;border-radius:3px}
.sk .g{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:5px;margin-top:8px}
.sk .th{aspect-ratio:1;border-radius:8px;background:var(--grå) center/cover}
.sk .tom{color:var(--mut);text-align:center;padding:30px 0}
.sk .mer{text-align:center;color:var(--acc);padding:12px}
`;

function byggSøkHtml(D, y) {
  const data = JSON.stringify(D).replace(/</g, "\\u003c");
  return String.raw`<!doctype html><html lang="nb"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><style>
${OVERSIKT_CSS}
${SØK_CSS}
</style></head><body class="sk"><div id="app"><h1>Søk</h1>
<input type="search" id="q" placeholder="Kunde, adresse, notat, #etikett …" autocomplete="off" autocapitalize="off">
<div class="rad"><select id="per"><option value="0">Alle datoer</option><option value="30">Siste 30 dager</option><option value="90">Siste 90 dager</option><option value="365">Siste år</option></select><select id="pro"><option value="">Alle prosjekter</option></select></div>
<div id="fl"></div><div id="tags"></div><div id="sum"></div><div id="res"></div></div>
<script>
var D = ${data};
var Y0 = ${Math.max(0, Math.round(y || 0))};
var DAGER = D.dager, S = D.s || {};
var have = {}, vis = 40, tim = null, ttim = null, ex = "";
var MND = ["januar","februar","mars","april","mai","juni","juli","august","september","oktober","november","desember"];
var UKE = ["sø","ma","ti","on","to","fr","lø"];
function esc(t){return String(t==null?"":t).replace(/[&<>"]/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]})}
function tt(m){m=Math.round(m);var h=Math.floor(m/60),r=m%60;return h&&r?h+" t "+r+" min":h?h+" t":r+" min"}
function dd(d){var x=new Date(+d.slice(0,4),+d.slice(5,7)-1,+d.slice(8,10));return UKE[x.getDay()]+" "+d.slice(8,10)+"."+d.slice(5,7)+"."+d.slice(0,4)}
function lav(t){return String(t||"").toLowerCase()}
DAGER.forEach(function(d){
  var h=[d.dag,d.dag.slice(8,10)+"."+d.dag.slice(5,7)+"."+d.dag.slice(0,4),MND[+d.dag.slice(5,7)-1],d.sted];
  d.p=[];d.min=0;
  d.lin.forEach(function(l){d.min+=l.min;if(d.p.indexOf(l.p)<0)d.p.push(l.p);h.push(l.p,l.u,l.b)});
  d.tekst.forEach(function(x){h.push(x.l,x.t)});
  d.bilder.forEach(function(b){h.push(b.p,b.u,b.k,b.f?"felles":b.p?"":"privat")});
  d.steder.forEach(function(s){h.push(s)});
  d.h=lav(h.join(" \n "));
  d.utenK=d.bilder.some(function(b){return !b.k});
});
function sett(){return {q:document.getElementById("q").value,per:document.getElementById("per").value,pro:document.getElementById("pro").value,bb:!!S.bb,uk:!!S.uk}}
function nav(type,obj){obj=obj||{};obj.s=sett();var u="tidpaasted://"+type+"?d="+encodeURIComponent(JSON.stringify(obj))+"&y="+Math.round(window.scrollY)+"&t="+Date.now();(window.__nav||function(x){location.href=x})(u)}
function tokens(){return lav(document.getElementById("q").value).split(/\s+/).filter(Boolean)}
function treff(){
  var tk=tokens(),per=+document.getElementById("per").value,pro=document.getElementById("pro").value;
  var grense=null;if(per){var g=new Date();g.setDate(g.getDate()-per);grense=g.getFullYear()+"-"+("0"+(g.getMonth()+1)).slice(-2)+"-"+("0"+g.getDate()).slice(-2)}
  return DAGER.filter(function(d){
    if(grense&&d.dag<grense)return false;
    if(pro&&d.p.indexOf(pro)<0)return false;
    if(S.bb&&!d.bilder.length)return false;
    if(S.uk&&!d.utenK)return false;
    for(var i=0;i<tk.length;i++)if(d.h.indexOf(tk[i])<0)return false;
    return true;
  });
}
function mark(t,tk){
  var s=esc(t);tk.forEach(function(k){if(!k)return;var e=esc(k).replace(/[.*+?^$()|[\]\\{}]/g,"\\$&");s=s.replace(new RegExp("("+e+")","gi"),"<mark>$1</mark>")});return s;
}
function treffLinjer(d,tk){
  var ut=[];
  function har(t){var l=lav(t);return tk.some(function(k){return l.indexOf(k)>=0})}
  d.tekst.forEach(function(x){if(!tk.length||har(x.t)||har(x.l))ut.push({l:x.l,t:x.t})});
  d.lin.forEach(function(l){var t=l.p+(l.u?" › "+l.u:"")+(l.b?": "+l.b:"");if(tk.length&&har(t))ut.push({l:"Tid · "+tt(l.min),t:t})});
  d.bilder.forEach(function(b){if(b.k&&(!tk.length||har(b.k)||har(b.p+" "+b.u)))ut.push({l:"Bilde"+(b.p?" · "+b.p:b.f?" · Felles":" · Privat"),t:b.k,id:b.id})});
  d.steder.forEach(function(s){if(tk.length&&har(s))ut.push({l:"Sted",t:s})});
  return ut.slice(0,5);
}
function tegn(){
  var tk=tokens(),r=treff(),min=0,h="";
  r.forEach(function(d){min+=d.min});
  var sum="";
  if(r.length){
    var f=r[r.length-1].dag,s=r[0].dag;
    sum='<div class="oppsum"><b>'+r.length+(r.length==1?" dag":" dager")+" · "+tt(min)+'</b><small>'+dd(f)+(f!==s?" – "+dd(s):"")+'</small>';
    var pm={};DAGER.length&&tk.length&&r.forEach(function(d){d.lin.forEach(function(l){var n=lav(l.p);if(tk.every(function(k){return n.indexOf(k)>=0})){pm[l.p]=pm[l.p]||{min:0,dager:{}};pm[l.p].min+=l.min;pm[l.p].dager[d.dag]=1}})});
    Object.keys(pm).forEach(function(p){sum+='<small>'+esc(p)+': '+Object.keys(pm[p].dager).length+' dager med '+tt(pm[p].min)+' ført på prosjektet</small>'});
    sum+='<span class="kn" data-del="1">Del datoliste</span><span class="kn" data-rap="1">Prosjektrapport …</span></div>';
  }
  document.getElementById("sum").innerHTML=sum;
  r.slice(0,vis).forEach(function(d){
    h+='<div class="res" data-dag="'+esc(d.k)+'"><div class="t"><span>'+esc(dd(d.dag))+'</span><span>'+(d.min?tt(d.min):"")+'</span></div>';
    if(d.p.length)h+='<div class="p">'+esc(d.p.join(", "))+'</div>';
    treffLinjer(d,tk).forEach(function(x){h+='<div class="s"'+(x.id?' data-open="'+esc(x.id)+'" style="cursor:pointer"':'')+'><i>'+esc(x.l)+'</i>'+mark(x.t,tk)+'</div>'});
    if(d.bilder.length){
      h+='<div class="g">';d.bilder.slice(0,8).forEach(function(b){h+='<div class="th'+(ex===b.id?' ex':'')+'" data-ex="'+esc(b.id)+'" data-st="'+esc(b.id)+'"'+(have[b.id]?' style="background-image:url(\''+have[b.id]+'\')"':'')+'></div>'});
      h+='</div>';
      d.bilder.slice(0,8).forEach(function(b){if(ex!==b.id)return;
        h+='<div class="eks"><div class="im" data-open="'+esc(b.id)+'"'+(have[b.id]?' style="background-image:url(\''+have[b.id]+'\')"':'')+'></div><div class="kt" data-open="'+esc(b.id)+'">'+(b.k?esc(b.k):'<i>Ingen kommentar</i>')+'<small>'+esc(b.p?b.p+(b.u?" › "+b.u:""):b.f?"Felles":"Privat")+' · trykk for å åpne bildet</small></div></div>'});
      if(d.bilder.length>8)h+='<div class="p">+ '+(d.bilder.length-8)+' bilder</div>';
    }
    h+='</div>';
  });
  if(r.length>vis)h+='<div class="mer" data-mer="1">Vis flere ('+(r.length-vis)+')</div>';
  if(!r.length)h='<div class="tom">'+(DAGER.length?"Ingen treff":"Ingenting å søke i ennå")+'</div>';
  document.getElementById("res").innerHTML=h;
  bestillTum();
}
function bestillTum(){
  clearTimeout(ttim);ttim=setTimeout(function(){
    var ids=[];document.querySelectorAll(".th[data-st]").forEach(function(e){var i=e.getAttribute("data-st");if(!have[i]&&ids.indexOf(i)<0)ids.push(i)});
    if(ids.length)nav("tumb",{ids:ids.slice(0,40)});
  },200);
}
function setThumbs(o){
  Object.keys(o).forEach(function(i){have[i]=o[i]});
  document.querySelectorAll(".th[data-st]").forEach(function(e){var u=have[e.getAttribute("data-st")];if(u)e.style.backgroundImage="url('"+u+"')"});
}
function bygg(){
  var pro=document.getElementById("pro"),ps={};DAGER.forEach(function(d){d.p.forEach(function(p){ps[p]=1})});
  Object.keys(ps).sort().forEach(function(p){var o=document.createElement("option");o.textContent=p;o.value=p;pro.appendChild(o)});
  document.getElementById("q").value=S.q||"";document.getElementById("per").value=S.per||"0";pro.value=S.pro||"";
  var tg={};DAGER.forEach(function(d){(d.h.match(/#[\wæøå-]+/g)||[]).forEach(function(t){tg[t]=(tg[t]||0)+1})});
  var tl=Object.keys(tg).sort(function(a,b){return tg[b]-tg[a]}).slice(0,12);
  document.getElementById("tags").innerHTML=tl.map(function(t){return '<span class="ch" data-tag="'+esc(t)+'">'+esc(t)+'</span>'}).join("");
  fl();
}
function fl(){document.getElementById("fl").innerHTML='<span class="ch'+(S.bb?' på':'')+'" data-bb="1">Bare med bilder</span><span class="ch'+(S.uk?' på':'')+'" data-uk="1">Bilder uten kommentar</span>'}
function tekstListe(){
  var r=treff().slice().reverse();
  return r.map(function(d){return dd(d.dag)+(d.min?" · "+tt(d.min):"")+(d.p.length?" · "+d.p.join(", "):"")}).join("\n");
}
document.addEventListener("input",function(e){if(e.target.id==="q"){vis=40;clearTimeout(tim);tim=setTimeout(tegn,150)}});
document.addEventListener("change",function(e){if(e.target.id==="per"||e.target.id==="pro"){vis=40;tegn()}});
document.addEventListener("click",function(e){
  var t=e.target.closest("[data-tag],[data-bb],[data-uk],[data-del],[data-rap],[data-mer],.th[data-id],[data-dag],[data-ex],[data-open]");if(!t)return;
  if(t.dataset.tag){var q=document.getElementById("q");q.value=(q.value.trim()+" "+t.dataset.tag).trim();vis=40;tegn()}
  else if(t.dataset.bb){S.bb=!S.bb;fl();tegn()}
  else if(t.dataset.uk){S.uk=!S.uk;fl();tegn()}
  else if(t.dataset.del){nav("del",{tekst:tekstListe()})}
  else if(t.dataset.rap){var r=treff();nav("rapport",{sted:r.length?r[0].sted:""})}
  else if(t.dataset.mer){vis+=40;tegn()}
  else if(t.dataset.open){e.stopPropagation();nav("stor",{id:t.dataset.open})}
  else if(t.dataset.ex){e.stopPropagation();ex=(ex===t.dataset.ex)?"":t.dataset.ex;tegn()}
  else if(t.dataset.dag){var k=t.dataset.dag,i=k.lastIndexOf("|");nav("dag",{sted:k.slice(0,i),dag:k.slice(i+1)})}
});
bygg();tegn();
if(Y0)window.scrollTo(0,Y0);
</script></body></html>`;
}

async function søkSide(innst) {
  const wv = new WebView();
  let st = { q: "", per: "0", pro: "", bb: false, uk: false };
  const bygg = y => byggSøkHtml({ dager: byggSøkDager(), s: st }, y);
  const kø = [];
  let opptatt = false;
  const behandle = async t => {
    const o = t.d || {};
    if (o.s) st = o.s;
    if (t.type === "dag") {
      await dagsside(o.sted, o.dag, null, null);
      await wv.loadHTML(bygg(t.y));
    } else if (t.type === "stor") {
      const sti = bildeSti(o.id, false);
      if (fm.fileExists(sti)) await QuickLook.present(sti, false);
    } else if (t.type === "tumb") {
      const ut = {};
      (o.ids || []).forEach(id => {
        try {
          ut[id] = "data:image/jpeg;base64," + fm.read(bildeSti(id, true)).toBase64String();
        } catch (e) {}
      });
      if (wv.evaluateJavaScript) await wv.evaluateJavaScript("setThumbs(" + JSON.stringify(ut) + ")", false);
    } else if (t.type === "del") {
      if (typeof ShareSheet !== "undefined") await ShareSheet.present([o.tekst || ""]);
    } else if (t.type === "rapport") {
      await prosjektRapportDialog(o.sted || (lastInnst().sisteJobb || ""), innst, null);
    }
  };
  const tøm = async () => {
    if (opptatt) return;
    opptatt = true;
    try {
      while (kø.length) await behandle(kø.shift());
    } catch (e) {
      dbg("søk-feil: " + (e && e.message ? e.message : e));
    }
    opptatt = false;
  };
  wv.shouldAllowRequest = req => {
    const u = String(req.url);
    if (u.indexOf("tidpaasted://") !== 0) return true;
    const mt = /^tidpaasted:\/\/(\w+)/.exec(u);
    if (!mt) return false;
    const q = k => {
      const r = new RegExp("[?&]" + k + "=([^&]*)").exec(u);
      return r ? r[1] : "";
    };
    let d = null;
    try {
      d = JSON.parse(decodeURIComponent(q("d")));
    } catch (e) {
      return false;
    }
    kø.push({ type: mt[1], d, y: parseInt(q("y"), 10) || 0 });
    if (typeof Timer !== "undefined") Timer.schedule(30, false, tøm);
    return false;
  };
  await wv.loadHTML(bygg(0));
  await presenterVV(wv);
  await tøm();
}

// ===== Ordrer: kunder og bestillinger som ikke er igangsatt ennå =====
const ORDREFIL = () => fm.joinPath(NOTATDIR(), "ordrer.json");
const ORDRESTATUS = [
  ["ny", "Ikke påbegynt"],
  ["tilbud", "Tilbud gitt"],
  ["bekreftet", "Bekreftet"],
  ["igang", "Igangsatt"],
  ["ferdig", "Ferdig"],
];
let ordreData = null;
function lastOrdrer() {
  if (ordreData) return ordreData;
  ordreData = { ordrer: [] };
  try {
    if (fm.fileExists(ORDREFIL())) {
      const o = JSON.parse(fm.readString(ORDREFIL()));
      if (o && Array.isArray(o.ordrer)) ordreData = o;
    }
  } catch (e) {}
  ordreData.ordrer.forEach(normOrdre);
  return ordreData;
}
function normOrdre(o) {
  o.kunde = Object.assign({ navn: "", tlf: "", epost: "", adresse: "" }, o.kunde || {});
  o.tekst = o.tekst || "";
  o.frist = o.frist || "";
  o.pris = o.pris || "";
  o.status = ORDRESTATUS.some(s => s[0] === o.status) ? o.status : "ny";
  o.notater = Array.isArray(o.notater) ? o.notater : [];
  o.bilder = Array.isArray(o.bilder) ? o.bilder : [];
  o.prosjekt = o.prosjekt || "";
  o.endret = o.endret || Date.now();
  return o;
}
function lagreOrdreFil() {
  if (!fm.fileExists(NOTATDIR())) fm.createDirectory(NOTATDIR(), true);
  fm.writeString(ORDREFIL(), JSON.stringify(lastOrdrer()));
}
const hentOrdre = id => lastOrdrer().ordrer.find(o => o.id === id && !o.slettet) || null;
function lagreOrdre(o) {
  o.endret = Date.now();
  lagreOrdreFil();
}
function nyOrdreObj(innst) {
  const o = normOrdre({
    id: "o" + Date.now().toString(36) + Math.floor(Math.random() * 1296).toString(36),
    opprettet: Date.now(),
    av: (innst && innst.ansatt) || "",
  });
  lastOrdrer().ordrer.push(o);
  lagreOrdre(o);
  return o;
}
function slettOrdre(id) {
  const d = lastOrdrer();
  const o = d.ordrer.find(x => x.id === id);
  if (!o) return;
  o.bilder.forEach(b => fjernBildefiler(b.id));
  const i = d.ordrer.indexOf(o);
  d.ordrer[i] = { id, slettet: true, endret: Date.now(), kunde: {}, notater: [], bilder: [] };
  lagreOrdreFil();
}
// Oppdaterer en ordre fra siden (skjemafelt, notater, bilder), uten å røre prosjektkobling
function ordreOppdater(inn) {
  const o = hentOrdre(inn && inn.id);
  if (!o) return null;
  const s = (x, n) => String(x == null ? "" : x).slice(0, n);
  o.kunde = { navn: s(inn.kunde && inn.kunde.navn, 120).trim(), tlf: s(inn.kunde && inn.kunde.tlf, 40).trim(), epost: s(inn.kunde && inn.kunde.epost, 120).trim(), adresse: s(inn.kunde && inn.kunde.adresse, 200).trim() };
  o.tekst = s(inn.tekst, 4000);
  o.frist = /^\d{4}-\d{2}-\d{2}$/.test(inn.frist || "") ? inn.frist : "";
  o.pris = s(inn.pris, 40).trim();
  if (ORDRESTATUS.some(x => x[0] === inn.status)) o.status = inn.status;
  o.notater = (inn.notater || []).map(n => ({ id: s(n.id, 30), t: s(n.t, 4000), ts: n.ts || Date.now() })).filter(n => n.t.trim());
  const gml = o.bilder;
  o.bilder = (inn.bilder || [])
    .filter(b => b && b.id)
    .map(b => {
      const g = gml.find(x => x.id === b.id) || {};
      const ut = { id: b.id, k: s(b.k, 500).trim(), r: g.r || 0 };
      if (g.t) ut.t = g.t;
      return ut;
    });
  gml.forEach(b => {
    if (!o.bilder.some(x => x.id === b.id)) fjernBildefiler(b.id);
  });
  lagreOrdre(o);
  return o;
}
// Gjør ordren til et prosjekt (navn = kunde)
function startOrdre(o) {
  const m = lastMan();
  const forrigeSiste = m.siste;
  const base = (o.kunde.navn || "").trim() || "Ordre";
  let navn = base;
  let i = 2;
  while (lastOrdrer().ordrer.some(x => x.id !== o.id && !x.slettet && x.prosjekt === navn)) navn = `${base} (${i++})`;
  noterProsjekt(navn, "");
  m.siste = forrigeSiste;
  lagreMan();
  o.prosjekt = navn;
  o.status = "igang";
  lagreOrdre(o);
  return navn;
}
// Ordre som hører til et prosjekt, til rapporten
function ordreForProsjekt(navn) {
  return lastOrdrer().ordrer.find(o => !o.slettet && o.prosjekt === navn) || null;
}
function ordreRapport(o, medBilder) {
  const tekst = [
    "Ordre: " + [o.kunde.navn, o.kunde.adresse].filter(Boolean).join(", "),
    o.tekst,
    ...o.notater.map(n => n.t),
  ].filter(Boolean).join("\n");
  const bilder = medBilder
    ? o.bilder
        .map(b => {
          try {
            return { b: fm.read(bildeSti(b.id, false)).toBase64String(), k: b.k };
          } catch (e) {
            return null;
          }
        })
        .filter(Boolean)
    : [];
  return { tekst, bilder };
}

const ORDRE_CSS = `
.od .kort2 h3{margin-bottom:6px}
.od .st{display:inline-block;font-size:12px;padding:2px 8px;border-radius:10px;background:var(--grå);color:var(--mut)}
.od .st.igang{background:var(--acc2);color:var(--acc)}
.od .oc{background:var(--kort);border-radius:14px;padding:12px;margin:0 0 10px}
.od .oc .t{display:flex;justify-content:space-between;align-items:center;gap:8px;font-weight:600}
.od .oc .m{color:var(--mut);font-size:13px;margin-top:3px}
.od .oc .fr.sen{color:#ff453a;font-weight:600}
.od .felt{margin:0 0 8px}
.od .felt label{display:block;font-size:12px;color:var(--mut);margin:0 0 3px}
.od .m2{display:flex;gap:6px}
.od .m2 .knapp2{margin:0;flex:0 0 auto;padding:9px 12px}
.od input[type=tel],.od input[type=email]{font:inherit;width:100%;padding:9px 10px;border:0;border-radius:10px;background:var(--grå);color:var(--fg);min-height:40px;-webkit-appearance:none}
.od label.lite{display:block}
.od input[type=date]{font:inherit;width:100%;padding:9px 10px;border:0;border-radius:10px;background:var(--grå);color:var(--fg);min-height:40px}
.od .rad3{display:flex;gap:6px;margin:0 0 10px}
.od .rad3>*{flex:1;min-width:0}
.od h1{font-size:26px;margin:0 0 8px}
.od .tilb{color:var(--acc);margin:0 0 10px;display:inline-block}
`;

function byggOrdreHtml(D, y) {
  const data = JSON.stringify(D).replace(/</g, "\\u003c");
  return String.raw`<!doctype html><html lang="nb"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><style>
${OVERSIKT_CSS}
${DAGSIDE_CSS}
${ORDRE_CSS}
</style></head><body class="ds od"><div id="app"></div><div id="ark"></div>${BILDE_HTML}
<script>
${BILDE_JS}
var D = ${data};
var Y0 = ${Math.max(0, Math.round(y || 0))};
var O = null, F = D.f || "aktive", Q = D.q || "", bOpen = (D.bild === undefined || D.bild === null || D.bild < 0) ? null : D.bild, slettKlar = "", tim = null, nb = false, nbAnt = 0;
var STATUS = D.status;
function esc(t){return String(t==null?"":t).replace(/[&<>"]/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]})}
function nav(type,obj){var u="tidpaasted://"+type+"?d="+encodeURIComponent(JSON.stringify(obj||{}))+"&y="+Math.round(window.scrollY)+"&t="+Date.now();(window.__nav||function(x){location.href=x})(u)}
function snap(){return O}
function lagre(){clearTimeout(tim);tim=setTimeout(function(){nav("lagre",{o:snap(),f:F,q:Q})},450)}
function handling(type,x){clearTimeout(tim);nav(type,{o:O?snap():null,x:x||{},f:F,q:Q})}
function iDag(){var d=new Date();return d.getFullYear()+"-"+("0"+(d.getMonth()+1)).slice(-2)+"-"+("0"+d.getDate()).slice(-2)}
function dato(d){return d?d.slice(8,10)+"."+d.slice(5,7)+"."+d.slice(0,4):""}
function stNavn(s){for(var i=0;i<STATUS.length;i++)if(STATUS[i][0]===s)return STATUS[i][1];return s}
function liste(){
  var tk=Q.toLowerCase().split(/\s+/).filter(Boolean);
  var r=D.ordrer.filter(function(o){
    if(F==="aktive"&&o.status==="ferdig")return false;
    if(F==="ferdig"&&o.status!=="ferdig")return false;
    var h=[o.kunde.navn,o.kunde.tlf,o.kunde.epost,o.kunde.adresse,o.tekst,o.pris,o.prosjekt,o.notater.map(function(n){return n.t}).join(" "),o.bilder.map(function(b){return b.k}).join(" ")].join(" ").toLowerCase();
    return tk.every(function(k){return h.indexOf(k)>=0});
  });
  r.sort(function(a,b){if(a.frist&&b.frist&&a.frist!==b.frist)return a.frist<b.frist?-1:1;if(a.frist&&!b.frist)return -1;if(!a.frist&&b.frist)return 1;return b.endret-a.endret});
  return r;
}
function tegnListe(){
  var h='<h1>Ordrer</h1><div class="rad3"><input type="text" autocapitalize="sentences" id="oq" placeholder="Søk i kunde, adresse, tekst …" value="'+esc(Q)+'"></div>';
  [["aktive","Aktive"],["alle","Alle"],["ferdig","Ferdige"]].forEach(function(f){h+='<span class="ch'+(F===f[0]?' på':'')+'" data-f="'+f[0]+'">'+f[1]+'</span>'});
  h+='<div class="knapp2" data-ny="1">+ Ny ordre</div><div id="lst">'+listeHtml()+'</div>';
  document.getElementById("app").innerHTML=h;
}
function listeHtml(){
  var r=liste(),h="";
  r.forEach(function(o){
    var sen=o.frist&&o.frist<iDag()&&o.status!=="ferdig"&&o.status!=="igang";
    h+='<div class="oc" data-o="'+esc(o.id)+'"><div class="t"><span>'+esc(o.kunde.navn||"(uten navn)")+'</span><span class="st'+(o.status==="igang"?' igang':'')+'">'+esc(stNavn(o.status))+'</span></div>';
    if(o.tekst)h+='<div class="m">'+esc(o.tekst.length>90?o.tekst.slice(0,90)+"…":o.tekst)+'</div>';
    var m=[];if(o.kunde.adresse)m.push(esc(o.kunde.adresse));if(o.frist)m.push('<span class="fr'+(sen?' sen':'')+'">Frist '+dato(o.frist)+'</span>');if(o.pris)m.push(esc(o.pris));if(o.bilder.length)m.push(o.bilder.length+' bilde'+(o.bilder.length>1?'r':''));if(o.prosjekt)m.push('Prosjekt: '+esc(o.prosjekt));
    if(m.length)h+='<div class="m">'+m.join(" · ")+'</div>';
    h+='</div>';
  });
  if(!r.length)h='<div class="lite" style="text-align:center;padding:30px 0">'+(D.ordrer.length?"Ingen treff":"Ingen ordrer ennå. Trykk «Ny ordre».")+'</div>';
  return h;
}
function felt(id,etikett,verdi,type,knapp){
  return '<div class="felt"><label>'+etikett+'</label>'+(knapp?'<div class="m2">':'')+'<input type="'+(type||"text")+'" id="'+id+'" value="'+esc(verdi)+'" autocomplete="off"'+((type||"text")==="text"?' autocapitalize="sentences"':'')+'>'+(knapp?'<span class="knapp2" data-k="'+knapp[0]+'">'+knapp[1]+'</span></div>':'')+'</div>';
}
function tegnOrdre(){
  var h='<span class="tilb" data-tilbake="1">‹ Alle ordrer</span><h1>'+esc(O.kunde.navn||"Ny ordre")+'</h1>';
  h+='<div class="kort2"><h3>Kunde</h3>'+felt("kn","Navn",O.kunde.navn)+felt("kt","Telefon",O.kunde.tlf,"tel",["ring","Ring"])+felt("ke","E-post",O.kunde.epost,"email",["epost","Send"])+felt("ka","Adresse",O.kunde.adresse,"text",["kart","Kart"])+'</div>';
  h+='<div class="kort2"><h3>Ordre</h3><div class="felt"><label>Beskrivelse</label><textarea autocapitalize="sentences" id="ot" placeholder="Hva skal gjøres? Mål, stoff, farge …">'+esc(O.tekst)+'</textarea></div><div class="tidg"><div class="felt"><label>Ønsket ferdig</label><input type="date" id="of" value="'+esc(O.frist)+'"></div>'+felt("op","Pris / anslag",O.pris)+'</div>';
  h+='<label class="lite">Status</label>';
  STATUS.forEach(function(s){h+='<span class="ch'+(O.status===s[0]?' på':'')+'" data-s="'+s[0]+'">'+s[1]+'</span>'});
  if(O.prosjekt)h+='<div class="lite">Prosjekt: '+esc(O.prosjekt)+'</div>';
  else if(O.status!=="ferdig")h+='<div class="knapp2" data-start="1">Sett i gang – opprett prosjekt</div>';
  h+='</div>';
  h+='<div class="kort2"><h3>Bilder</h3><div class="gr">';
  O.bilder.forEach(function(b,i){h+='<div class="th" data-bi="'+i+'" style="background-image:'+(D.thumbs[b.id]?"url('"+D.thumbs[b.id]+"')":"none")+'">'+(b.k?'<i>✎</i>':'')+'<span>'+esc(b.k||"Bilde "+(i+1))+'</span></div>'});
  h+='<div class="th pl" data-nytt="1">+ Bilde</div></div></div>';
  h+='<div class="kort2"><h3>Notater</h3>';
  O.notater.forEach(function(n,i){h+='<div class="pnotat"><textarea autocapitalize="sentences" data-nt="'+i+'" placeholder="Notat">'+esc(n.t)+'</textarea><div class="knapp2 r" data-nd="'+i+'" style="margin:0">'+(slettKlar==="n"+i?"Trykk igjen for å slette":"Slett notat")+'</div></div>'});
  h+='<div class="add2" data-nn="1">+ Notat</div></div>';
  h+='<div class="knapp2 r" data-slett="1">'+(slettKlar==="o"?"Trykk igjen for å slette ordren":"Slett ordren")+'</div>';
  document.getElementById("app").innerHTML=h;
}
function tegnArk(){
  var a=document.getElementById("ark"),h="";
  if(nb){
    h='<div class="ark"><h2><span>Nytt bilde</span><span style="color:var(--acc)" data-lukk="1">Lukk</span></h2>'+(nbAnt?'<div class="lite" style="text-align:center;margin:4px 0 8px">'+nbAnt+' lagt til. Ta flere, eller trykk Lukk.</div>':'')+'<div class="knapp2" data-kam="kamera">Ta bilde</div><div class="knapp2" data-kam="bibliotek">Velg fra bibliotek</div><div class="lite" data-kamn="kamera" style="text-align:center;margin-top:10px;text-decoration:underline">Virker ikke kameraet? Bruk Scriptable-kameraet</div></div>';
  } else if(bOpen!==null&&O&&O.bilder[bOpen]){
    var b=O.bilder[bOpen];
    h='<div class="ark"><h2><span>Bilde</span><span style="color:var(--acc)" data-lukk="1">Ferdig</span></h2><div class="stor" style="background-image:'+(D.thumbs[b.id]?"url('"+D.thumbs[b.id]+"')":"none")+'"></div>';
    h+='<div class="knapp2" data-vis="1" style="margin:0 0 6px">Vis i full størrelse</div><div class="knapp2" data-tegn="1" style="margin:0 0 10px">Tegn på bildet (pil, ring, penn)'+(b.t?' ✓':'')+'</div>';
    h+='<label class="lite">Kommentar</label><textarea autocapitalize="sentences" id="bk" placeholder="Kommentar til bildet …">'+esc(b.k||"")+'</textarea>';
    h+='<div class="knapp2 r" data-bd="1">'+(slettKlar==="b"?"Trykk igjen for å slette":"Slett bilde")+'</div></div>';
  }
  a.innerHTML=h;
  document.body.style.overflow=h?"hidden":"";
}
function tegn(){if(O)tegnOrdre();else tegnListe();tegnArk()}
document.addEventListener("input",function(e){
  var t=e.target,id=t.id;
  if(id==="oq"){Q=t.value;document.getElementById("lst").innerHTML=listeHtml();return}
  if(!O)return;
  if(id==="kn"){O.kunde.navn=t.value;lagre()}
  else if(id==="kt"){O.kunde.tlf=t.value;lagre()}
  else if(id==="ke"){O.kunde.epost=t.value;lagre()}
  else if(id==="ka"){O.kunde.adresse=t.value;lagre()}
  else if(id==="ot"){O.tekst=t.value;lagre()}
  else if(id==="of"){O.frist=t.value;lagre()}
  else if(id==="op"){O.pris=t.value;lagre()}
  else if(id==="bk"&&bOpen!==null){O.bilder[bOpen].k=t.value;lagre()}
  else if(t.dataset&&t.dataset.nt!==undefined){O.notater[+t.dataset.nt].t=t.value;lagre()}
});
document.addEventListener("click",function(e){
  var t=e.target.closest("[data-f],[data-ny],[data-o],[data-tilbake],[data-k],[data-s],[data-start],[data-bi],[data-nytt],[data-nd],[data-nn],[data-slett],[data-lukk],[data-kam],[data-kamn],[data-vis],[data-tegn],[data-bd]");if(!t)return;var d=t.dataset;
  if(d.f){F=d.f;tegnListe()}
  else if(d.ny!==undefined){handling("ny")}
  else if(d.o){handling("apne",{id:d.o})}
  else if(d.tilbake!==undefined){handling("tilbake")}
  else if(d.k){var v=d.k==="ring"?O.kunde.tlf:d.k==="epost"?O.kunde.epost:O.kunde.adresse;if(v)handling(d.k,{v:v})}
  else if(d.s){O.status=d.s;lagre();tegnOrdre()}
  else if(d.start!==undefined){handling("start")}
  else if(d.bi!==undefined){bOpen=+d.bi;slettKlar="";tegnArk()}
  else if(d.nytt!==undefined){nb=true;nbAnt=0;tegnArk()}
  else if(d.nn!==undefined){O.notater.push({id:"n"+Date.now().toString(36),t:"",ts:Date.now()});tegnOrdre();var ta=document.querySelectorAll("[data-nt]");if(ta.length)ta[ta.length-1].focus()}
  else if(d.nd!==undefined){var i=+d.nd;if(slettKlar==="n"+i){O.notater.splice(i,1);slettKlar="";lagre()}else slettKlar="n"+i;tegnOrdre()}
  else if(d.slett!==undefined){if(slettKlar==="o")handling("slett");else{slettKlar="o";tegnOrdre()}}
  else if(d.lukk!==undefined){nb=false;bOpen=null;slettKlar="";tegnArk();if(O)tegnOrdre()}
  else if(d.kamn){nb=false;handling("bilde",{kilde:d.kamn})}
  else if(d.kam){velgBilder(d.kam==="bibliotek"?"bibl":"kamera",function(ut){
    ut.forEach(function(o){D.thumbs[o.id]="data:image/jpeg;base64,"+o.tum;O.bilder.push({id:o.id,k:"",r:0})});
    nbAnt+=ut.length;tegnOrdre();tegnArk();handling("bilder",{n:ut.length})})}
  else if(d.vis!==undefined&&bOpen!==null){handling("stor",{id:O.bilder[bOpen].id})}
  else if(d.tegn!==undefined&&bOpen!==null){handling("tegn",{id:O.bilder[bOpen].id,i:bOpen})}
  else if(d.bd!==undefined&&bOpen!==null){if(slettKlar==="b"){O.bilder.splice(bOpen,1);bOpen=null;slettKlar="";lagre();tegnArk();tegnOrdre()}else{slettKlar="b";tegnArk()}}
});
O=D.apen?(D.ordrer.filter(function(o){return o.id===D.apen})[0]||null):null;
tegn();
if(Y0)window.scrollTo(0,Y0);
</script></body></html>`;
}

async function ordreSide(innst) {
  await ventSynk();
  const wv = new WebView();
  let åpen = null;
  let bild = null;
  let f = "aktive";
  let q = "";
  const bygg = y => {
    const ordrer = lastOrdrer().ordrer.filter(o => !o.slettet);
    const thumbs = {};
    const o = åpen ? ordrer.find(x => x.id === åpen) : null;
    if (o) o.bilder.forEach(b => (thumbs[b.id] = tumUrl(b.id)));
    return byggOrdreHtml({ ordrer, status: ORDRESTATUS, thumbs, apen: o ? o.id : null, bild, f, q }, y);
  };
  const last = async y => wv.loadHTML(bygg(y));
  const kø = [];
  let opptatt = false;
  const behandle = async t => {
    const o = t.d || {};
    if (o.f) f = o.f;
    if (typeof o.q === "string") q = o.q;
    if (o.o && o.o.id) ordreOppdater(o.o);
    const id = o.o && o.o.id;
    if (t.type === "lagre") return;
    if (t.type === "bilder") {
      await hentNyeBilder(wv);
      return;
    }
    if (t.type === "ny") {
      åpen = nyOrdreObj(innst).id;
      bild = null;
      await last(0);
    } else if (t.type === "apne") {
      åpen = o.x.id;
      bild = null;
      await last(0);
    } else if (t.type === "tilbake") {
      åpen = null;
      bild = null;
      await last(0);
    } else if (t.type === "start") {
      const ord = hentOrdre(id);
      if (ord && !ord.prosjekt) startOrdre(ord);
      await last(t.y);
    } else if (t.type === "slett") {
      slettOrdre(id);
      åpen = null;
      await last(0);
    } else if (t.type === "bilde") {
      const ord = hentOrdre(id);
      const nyId = ord ? await skaffBildeFil(o.x.kilde) : null;
      if (nyId) {
        ord.bilder.push({ id: nyId, k: "", r: 0 });
        lagreOrdre(ord);
        bild = ord.bilder.length - 1;
      }
      await last(t.y);
    } else if (t.type === "stor") {
      const sti = bildeSti(o.x.id, false);
      if (fm.fileExists(sti)) await QuickLook.present(sti, false);
    } else if (t.type === "tegn") {
      await tegneBilde("", "", o.x.id, id);
      bild = o.x.i;
      await last(t.y);
    } else if (t.type === "ring") {
      Safari.open("tel:" + String(o.x.v).replace(/[^\d+]/g, ""));
    } else if (t.type === "epost") {
      Safari.open("mailto:" + o.x.v);
    } else if (t.type === "kart") {
      Safari.open("http://maps.apple.com/?q=" + encodeURIComponent(o.x.v));
    }
  };
  const tøm = async () => {
    if (opptatt) return;
    opptatt = true;
    try {
      while (kø.length) {
        // flere «lagre» på rad slås sammen til den siste
        while (kø.length > 1 && kø[0].type === "lagre" && kø[1].type === "lagre") kø.shift();
        await behandle(kø.shift());
      }
    } catch (e) {
      dbg("ordre-feil: " + (e && e.message ? e.message : e));
    }
    opptatt = false;
  };
  wv.shouldAllowRequest = req => {
    const u = String(req.url);
    if (u.indexOf("tidpaasted://") !== 0) return true;
    const mt = /^tidpaasted:\/\/(\w+)/.exec(u);
    if (!mt) return false;
    const qq = k => {
      const r = new RegExp("[?&]" + k + "=([^&]*)").exec(u);
      return r ? r[1] : "";
    };
    let d = null;
    try {
      d = JSON.parse(decodeURIComponent(qq("d")));
    } catch (e) {
      return false;
    }
    kø.push({ type: mt[1], d, y: parseInt(qq("y"), 10) || 0 });
    if (typeof Timer !== "undefined") Timer.schedule(30, false, tøm);
    return false;
  };
  await last(0);
  await presenterVV(wv);
  await tøm();
  // ordre med status «igangsatt» uten prosjekt får prosjekt
}

// ---- Synk av ordrer (egne filer: ordrer/<id>.json og ordrer/bilder/<id>.jpg) ----
async function synkOrdrer(innst) {
  const sd = lastSynk();
  sd.ordreSha = sd.ordreSha || {};
  sd.ordreSendt = sd.ordreSendt || {};
  sd.ordreBilde = sd.ordreBilde || {};
  const repo = innst.synk.repo;
  const d = lastOrdrer();
  let endret = false;
  // 1) hent endringer fra repoet
  const lst = await ghKall(innst, repo, "GET", "ordrer");
  const fjern = lst.status === 200 && Array.isArray(lst.json) ? lst.json.filter(x => /^o[\w]+\.json$/.test(x.name)) : [];
  for (const x of fjern) {
    const id = x.name.replace(/\.json$/, "");
    if (sd.ordreSha[id] === x.sha) continue;
    const g = await ghHent(innst, repo, "ordrer/" + x.name);
    if (!g) continue;
    let r = null;
    try {
      r = JSON.parse(g.tekst);
    } catch (e) {
      continue;
    }
    sd.ordreSha[id] = x.sha;
    sd.ordreSendt[id] = enkelHash(JSON.stringify(r));
    const lokal = d.ordrer.find(o => o.id === id);
    if (lokal && (lokal.endret || 0) >= (r.endret || 0)) continue;
    if (r.slettet) {
      if (lokal) (lokal.bilder || []).forEach(b => fjernBildefiler(b.id));
      d.ordrer = d.ordrer.filter(o => o.id !== id).concat([{ id, slettet: true, endret: r.endret || Date.now(), kunde: {}, notater: [], bilder: [] }]);
    } else {
      normOrdre(r);
      if (lokal) d.ordrer[d.ordrer.indexOf(lokal)] = r;
      else d.ordrer.push(r);
      for (const b of r.bilder) {
        const lagret = sd.ordreBilde[b.id];
        const rev = String(b.r || 0);
        if (lagret === rev && fm.fileExists(bildeSti(b.id, false))) continue;
        try {
          const data = await ghHentBytes(innst, repo, `ordrer/bilder/${b.id}.jpg`);
          fm.write(bildeSti(b.id, false), data);
          const img = Image.fromData(data);
          fm.write(bildeSti(b.id, true), Data.fromJPEG(skalerBilde(img, 360), 0.7));
          tumCache[b.id] = undefined;
          sd.ordreBilde[b.id] = rev;
        } catch (e) {
          dbg("ordrebilde feilet: " + (e && e.message ? e.message : e));
        }
      }
    }
    endret = true;
  }
  // sjefen kan ha satt ordren i gang: lag prosjektet her
  d.ordrer.filter(o => !o.slettet && o.status === "igang" && !o.prosjekt).forEach(o => {
    startOrdre(o);
    endret = true;
  });
  if (endret) lagreOrdreFil();
  // 2) send egne endringer
  for (const o of d.ordrer) {
    const tekst = JSON.stringify(o);
    const h = enkelHash(tekst);
    if (!o.slettet) {
      for (const b of o.bilder) {
        const rev = String(b.r || 0);
        if (sd.ordreBilde[b.id] === rev) continue;
        const sti = bildeSti(b.id, false);
        if (!fm.fileExists(sti)) continue;
        const rep = `ordrer/bilder/${b.id}.jpg`;
        const put = sha => ghKall(innst, repo, "PUT", rep, Object.assign({ message: "ordrebilde " + b.id, content: fm.read(sti).toBase64String() }, sha ? { sha } : {}));
        let r = await put();
        if (r.status === 422 || r.status === 409) {
          const g = await ghHent(innst, repo, rep);
          r = await put(g ? g.sha : undefined);
        }
        if (r.status === 200 || r.status === 201) sd.ordreBilde[b.id] = rev;
        else throw new Error(ghFeil(r));
      }
    }
    if (sd.ordreSendt[o.id] === h) continue;
    await ghSkriv(innst, repo, `ordrer/${o.id}.json`, tekst, "ordre " + o.id);
    sd.ordreSendt[o.id] = h;
    sd.ordreSha[o.id] = (sd.sha[repo + "/ordrer/" + o.id + ".json"]) || sd.ordreSha[o.id];
  }
}

// ==== LÅSTE PERIODER START
// Når en periode er sendt, lagres et øyeblikksbilde i Data/laast.json: timer og tider (registrering), notater,
// svar og endringer for perioden, innstillinger som påvirker utregningen, og utsnitt av tidslinjen for perioden.
// Låst periode åpnes skrivebeskyttet (timer og tider kan ikke endres), men rute og kart kan brukes.
const LÅSFIL = () => fm.joinPath(NOTATDIR(), "laast.json");
let låste = null;
let låsLesFeil = null;
let LÅST_MODUS = false;
function lastLåste() {
  if (låste) return låste;
  låste = {};
  låsLesFeil = null;
  try {
    if (fm.fileExists(LÅSFIL())) {
      const o = JSON.parse(fm.readString(LÅSFIL()));
      if (o && typeof o === "object" && !Array.isArray(o)) låste = o;
    }
  } catch (e) {
    låsLesFeil = String(e && e.message ? e.message : e);
  }
  return låste;
}
function lagreLåste() {
  if (låsLesFeil) throw new Error("Kunne ikke lese laast.json (" + låsLesFeil + "). Lagrer ikke, for å unngå å overskrive låste perioder.");
  if (!fm.fileExists(NOTATDIR())) fm.createDirectory(NOTATDIR(), true);
  fm.writeString(LÅSFIL(), JSON.stringify(lastLåste()));
}
const låsNøk = (sted, fra, til) => `${sted}|${fra}|${til}`;
const perFraTil = per => ({ fra: dagNøkkel(per.fra), til: dagNøkkel(new Date(per.til.getTime() - 1)) });
const nøkSted = k => k.slice(0, k.lastIndexOf("|"));
const nøkDato = k => k.slice(k.lastIndexOf("|") + 1);
const kopi = x => JSON.parse(JSON.stringify(x === undefined ? null : x));
function hentLås(sted, fra, til) {
  const e = lastLåste()[låsNøk(sted, fra, til)];
  return e && e.låst ? e : null;
}
const alleLåsOppføringer = () =>
  Object.keys(lastLåste())
    .map(k => lastLåste()[k])
    .filter(e => e && e.snap)
    .sort((a, b) => (a.låstTid < b.låstTid ? 1 : -1));
const låsDato = e => kortDato(dagNøkkel(new Date(e.låstTid)));

// Bare segmentene som ligger i perioden (med en dag margin), så fila blir liten
function utsnittTidslinje(data, per) {
  const segs = Array.isArray(data) ? data : (data && data.semanticSegments) || [];
  const a = +per.fra - 24 * 60 * MIN;
  const b = +per.til + 24 * 60 * MIN;
  const ut = segs.filter(s => {
    if (!s) return false;
    const s0 = +new Date(s.startTime);
    const e0 = +new Date(s.endTime);
    return !isNaN(s0) && !isNaN(e0) && e0 >= a && s0 <= b;
  });
  return { semanticSegments: ut };
}

// Kort sammendrag per dag, brukes til å se hva som er endret etter opplåsing
function dagSammendrag(dager, sted) {
  const o = {};
  dager.forEach(d => {
    o[d.nøkkel] = {
      tid: d.rader.map(r => `${hm(r.inn)}-${hmUt(r.ut, d.dato)}`).join(" og "),
      lunsj: d.lunsjMin,
      timer: varFmt(d.timerMs),
      hopp: !!d.hopp,
      linjer: hentReg(sted, d.nøkkel).linjer.map(linjeTekst),
      notat: hentNotat(sted, d.nøkkel).tekst || "",
    };
  });
  return o;
}
function sammenlignDager(a, b) {
  const ut = [];
  const nøkler = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  nøkler.forEach(k => {
    const dato = kortDato(k);
    const x = a[k];
    const y = b[k];
    if (!x) return ut.push(`${dato}: dag lagt til (${y.tid}, ${y.timer} t)`);
    if (!y) return ut.push(`${dato}: dag fjernet (var ${x.tid}, ${x.timer} t)`);
    if (x.hopp !== y.hopp) ut.push(`${dato}: ${y.hopp ? "dagen er utelatt" : "dagen er tatt med igjen"}`);
    if (x.tid !== y.tid) ut.push(`${dato}: tid ${x.tid} -> ${y.tid}`);
    if (x.lunsj !== y.lunsj) ut.push(`${dato}: lunsj ${x.lunsj} -> ${y.lunsj} min`);
    if (x.timer !== y.timer) ut.push(`${dato}: timer ${x.timer} -> ${y.timer}`);
    if (JSON.stringify(x.linjer) !== JSON.stringify(y.linjer)) ut.push(`${dato}: prosjektlinjer endret`);
    if (x.notat !== y.notat) ut.push(`${dato}: notat endret`);
  });
  return ut;
}

function låsPeriode(jobb, per, innst, jsonData, manuell, svar, S, dager, uten) {
  const n = perFraTil(per);
  const sted = jobb.navn;
  const reg = {};
  const not = {};
  const man = lastMan().dager;
  Object.keys(man).forEach(k => {
    if (nøkSted(k) === sted && nøkDato(k) >= n.fra && nøkDato(k) <= n.til) reg[k] = kopi(man[k]);
  });
  const nn = lastNotater();
  Object.keys(nn).forEach(k => {
    if (nøkSted(k) === sted && nøkDato(k) >= n.fra && nøkDato(k) <= n.til) not[k] = kopi(nn[k]);
  });
  const m = {};
  Object.keys(manuell).forEach(k => {
    const x = manuell[k];
    if (x && (x.start || x.slutt || (x.lunsj !== undefined && x.lunsj !== null) || x.hopp)) m[k] = x;
  });
  const l = lastLåste();
  const nøk = låsNøk(sted, n.fra, n.til);
  const gml = l[nøk];
  const historikk = gml && Array.isArray(gml.historikk) ? gml.historikk.slice() : [];
  if (gml && gml.snap) historikk.push({ versjon: gml.versjon, låstTid: gml.låstTid, åpnetTid: gml.åpnetTid || null, sum: gml.sum, snap: gml.snap });
  const dg = dager ? dagSammendrag(dager, sted) : null;
  const sumNå = { timer: S ? S.timer : null, sum: S ? S.sum : null };
  let endringsLogg = gml && Array.isArray(gml.endringsLogg) ? gml.endringsLogg.slice() : [];
  if (gml && gml.snap) {
    let ender = [];
    let sammenlignet = !!(gml.dager && dg);
    if (sammenlignet) {
      ender = sammenlignDager(gml.dager, dg);
      if (gml.sum && gml.sum.timer !== null && sumNå.timer !== null && gml.sum.timer !== sumNå.timer)
        ender.push(`Totalt: ${tidMs(gml.sum.timer)} -> ${tidMs(sumNå.timer)}`);
    }
    endringsLogg.push({ versjon: (gml.versjon || 1) + 1, tid: new Date().toISOString(), åpnet: gml.åpnetTid || null, sammenlignet, endringer: ender });
  }
  const felt = ["ansatt", "stilling", "sats", "timerMnd", "overtidFaktor", "lunsjMin", "avrund", "hjem"];
  const ii = {};
  felt.forEach(f => (ii[f] = kopi(innst[f])));
  l[nøk] = {
    sted,
    fra: n.fra,
    til: n.til,
    jobb: kopi(jobb),
    låst: true,
    låstTid: new Date().toISOString(),
    åpnetTid: null,
    versjon: (gml ? gml.versjon || 0 : 0) + 1,
    sum: sumNå,
    dager: dg,
    endringsLogg,
    snap: { innst: ii, per: { manuell: kopi(m), svar: kopi(svar), lagret: new Date().toISOString() }, reg, notater: not },
    tidslinje: utsnittTidslinje(jsonData, per),
    utenTidslinje: !!uten,
    historikk,
  };
  lagreLåste();
}
function låsOpp(e) {
  e.låst = false;
  e.åpnetTid = new Date().toISOString();
  lagreLåste();
}

// Åpner en lagret versjon skrivebeskyttet: byttes inn i minnet, og ingenting skrives til disk
async function åpneLåst(innst, e, snap) {
  snap = snap || e.snap;
  LÅST_MODUS = true;
  manuellData = { dager: kopi(snap.reg), prosjekter: [], aktiv: null, siste: null };
  manLesFeil = null;
  notater = kopi(snap.notater);
  perioder = {};
  perioder[låsNøk(e.sted, e.fra, e.til)] = kopi(snap.per);
  try {
    await tidslinjeØkt(innst, { e, snap });
  } finally {
    LÅST_MODUS = false;
    manuellData = null;
    notater = null;
    perioder = null;
    perSistLagret = "";
    manLesFeil = null;
  }
}

async function låstDialog(e) {
  const a = new GAlert();
  a.title = "Perioden er låst";
  a.message = `${e.sted} ${kortDato(e.fra)}–${kortDato(e.til)} ble sendt ${låsDato(e)} (versjon ${e.versjon}). Åpne den låste versjonen, eller lås opp for å endre.`;
  a.addAction("Åpne låst versjon");
  a.addAction("Lås opp og fortsett");
  a.addCancelAction("Avbryt");
  const v = await a.present();
  return v === 0 ? "åpne" : v === 1 ? "opp" : "avbryt";
}
async function bekreftLåsOpp(e) {
  const a = new GAlert();
  a.title = "Låse opp perioden?";
  a.message = "Den innsendte versjonen beholdes i historikken. Når du har rettet feilen og sendt på nytt, låses perioden igjen som en ny versjon.";
  a.addAction("Lås opp");
  a.addCancelAction("Avbryt");
  if ((await a.present()) !== 0) return false;
  låsOpp(e);
  return true;
}

// Liste over innsendte perioder (starter uten tidslinjefil)
async function låstePerioderMeny(innst) {
  for (;;) {
    const l = alleLåsOppføringer();
    const a = new GAlert();
    a.title = "Innsendte perioder";
    a.message = l.length ? "🔒 = låst. 🔓 = åpnet for endring (den innsendte versjonen kan fortsatt vises)." : "Ingen innsendte perioder er lagret ennå.";
    l.forEach(e => a.addAction(`${e.låst ? "🔒" : "🔓"} ${e.sted} · ${kortDato(e.fra)}–${kortDato(e.til)} · sendt ${låsDato(e)}`));
    const v = await sheetMedAvbryt(a, l.length, "Lukk");
    if (v < 0) return;
    const e = l[v];
    const b = new GAlert();
    b.title = `${e.sted} ${kortDato(e.fra)}–${kortDato(e.til)}`;
    b.message = `Versjon ${e.versjon}, sendt ${låsDato(e)}${e.sum && e.sum.timer !== null ? " · " + tidMs(e.sum.timer) : ""}${e.låst ? "" : "\nÅpnet for endring."}`;
    const valg = [["Åpne (som sendt)", () => åpneLåst(innst, e)]];
    (e.historikk || [])
      .slice()
      .reverse()
      .forEach(h => valg.push([`Tidligere versjon ${h.versjon} (sendt ${kortDato(dagNøkkel(new Date(h.låstTid)))})`, () => åpneLåst(innst, e, h.snap)]));
    if (e.låst) valg.push(["Lås opp …", async () => void (await bekreftLåsOpp(e))]);
    valg.forEach(x => b.addAction(x[0]));
    const w = await sheetMedAvbryt(b, valg.length, "Tilbake");
    if (w >= 0) await valg[w][1]();
  }
}
// ==== LÅSTE PERIODER SLUTT

// ==== EKSTRA: AUTOMATISK SIKKERHETSKOPI, PÅMINNELSE, AVVIKSJEKK, SAMMENLIGNING START
const BACKUPFILER = ["logg.json", "laast.json", "registrering.json", "notater.json", "perioder.json", "stedsnavn.json", "ordrer.json", "stedsindeks.json"];
const BACKUPROT = () => fm.joinPath(NOTATDIR(), "Backup");

// Kopierer dataene til Data/Backup/<dato> (maks én mappe per dag, de 5 siste beholdes).
// En fil i dagens kopi overskrives bare hvis kilden ikke er mindre, så en skadet fil ikke ødelegger kopien.
function autoBackup() {
  try {
    const mappe = NOTATDIR();
    if (!fm.fileExists(mappe) || LÅST_MODUS || TESTMODUS) return;
    const rot = BACKUPROT();
    const mål = fm.joinPath(rot, dagNøkkel(new Date()));
    for (const f of BACKUPFILER) {
      const kilde = fm.joinPath(mappe, f);
      if (!fm.fileExists(kilde)) continue;
      try {
        const m0 = fm.joinPath(mål, f);
        if (typeof fm.fileSize === "function" && fm.fileExists(m0) && fm.fileSize(m0) === fm.fileSize(kilde)) continue;
      } catch (e) {}
      const tekst = fm.readString(kilde);
      if (!tekst || tekst.length < 2) continue;
      const m = fm.joinPath(mål, f);
      if (fm.fileExists(m)) {
        if (fm.readString(m).length > tekst.length) continue;
        fm.remove(m);
      } else if (!fm.fileExists(mål)) fm.createDirectory(mål, true);
      fm.writeString(m, tekst);
    }
    const dager = fm.listContents(rot).filter(x => /^\d{4}-\d{2}-\d{2}$/.test(x)).sort();
    while (dager.length > 5) fm.remove(fm.joinPath(rot, dager.shift()));
  } catch (e) {
    dbg("autobackup feilet: " + (e && e.message ? e.message : e));
  }
}
async function gjenopprettAuto() {
  let dager = [];
  try {
    dager = fm.fileExists(BACKUPROT()) ? fm.listContents(BACKUPROT()).filter(x => /^\d{4}-\d{2}-\d{2}$/.test(x)).sort().reverse() : [];
  } catch (e) {}
  if (!dager.length) {
    await melding("Ingen automatiske kopier", "Det finnes ingen kopier ennå. De lages automatisk når du åpner scriptet.");
    return;
  }
  const a = new GAlert();
  a.title = "Gjenopprett fra automatisk kopi";
  a.message = "Velg dato. Filene i kopien erstatter dagens filer.";
  dager.forEach(d => a.addAction(`${kortDato(d)} (${fm.listContents(fm.joinPath(BACKUPROT(), d)).filter(f => /\.json$/.test(f)).length} filer)`));
  const v = await sheetMedAvbryt(a, dager.length, "Avbryt");
  if (v < 0) return;
  const b = new GAlert();
  b.title = "Gjenopprette?";
  b.message = `Logg, låste perioder, registreringer, notater og stedsnavn settes tilbake til ${kortDato(dager[v])}. Dagens versjon forsvinner.`;
  b.addDestructiveAction("Gjenopprett");
  b.addCancelAction("Avbryt");
  if ((await b.present()) !== 0) return;
  const kilde = fm.joinPath(BACKUPROT(), dager[v]);
  for (const f of fm.listContents(kilde)) {
    const m = fm.joinPath(NOTATDIR(), f);
    if (fm.fileExists(m)) fm.remove(m);
    fm.copy(fm.joinPath(kilde, f), m);
  }
  logg = null;
  låste = null;
  manuellData = null;
  notater = null;
  perioder = null;
  stedsnavn = null;
  await melding("Gjenopprettet", "Lukk og åpne scriptet på nytt.");
}

// ---- Påminnelse om å sende inn ----
const nesteNøkkel = k => dagNøkkel(nesteDag(datoFraNøkkel(k)));
function påminnelseInfo(innst) {
  const sted = innst.sisteJobb;
  if (!sted || innst.påminnelse === false || TESTMODUS) return null;
  const sendt = lastLogg().filter(e => e.sted === sted).map(e => e.til).sort();
  if (!sendt.length) return null;
  const fra = nesteNøkkel(sendt[sendt.length - 1]);
  const d = datoFraNøkkel(fra);
  const frist = new Date(d.getFullYear(), d.getMonth() + 1, 0, 15, 0);
  if (dagNøkkel(new Date()) < fra) return null; // ingenting nytt å sende
  if (innst.påminnelseHoppTil && dagNøkkel(new Date()) <= innst.påminnelseHoppTil) return null; // «ikke jobbet denne perioden»
  return { sted, fra, frist, forfalt: new Date() > frist };
}
const påminnelseTekst = innst => {
  const i = påminnelseInfo(innst);
  return i && i.forfalt ? `⚠ Perioden ${kortDato(i.fra)}–i dag er ikke sendt inn (frist ${kortDato(dagNøkkel(i.frist))}).` : "";
};
// «Har ikke jobbet denne perioden»: skjuler varselet ut inneværende måned
async function hoppOverPåminnelse(innst) {
  const nå = new Date();
  innst.påminnelseHoppTil = dagNøkkel(new Date(nå.getFullYear(), nå.getMonth() + 1, 0));
  lagreInnst(innst);
  await planleggPåminnelse(innst);
}
async function planleggPåminnelse(innst) {
  try {
    if (typeof Notification === "undefined" || TESTMODUS) return;
    await Notification.removePending(["timereg_paminnelse"]);
    const i = påminnelseInfo(innst);
    if (!i) return;
    let når = i.frist;
    if (i.forfalt) {
      const i2 = new Date();
      når = new Date(i2.getFullYear(), i2.getMonth(), i2.getDate() + 1, 9, 0);
    }
    const n = new Notification();
    n.identifier = "timereg_paminnelse";
    n.title = i.forfalt ? "Timelisten er ikke sendt" : "Husk å sende timeliste";
    n.body = `${i.sted}: perioden ${kortDato(i.fra)}–i dag er ikke sendt inn.`;
    n.setTriggerDate(når);
    try {
      n.openURL = URLScheme.forRunningScript();
    } catch (e) {}
    await n.schedule();
  } catch (e) {
    dbg("påminnelse feilet: " + (e && e.message ? e.message : e));
  }
}

// ---- Avvik før innsending ----
function finnAvvik(dager, sted, per) {
  const ut = [];
  const navn = d => `${UKEDAG[d.dato.getDay()]} ${dm(d.dato)}`;
  dager
    .filter(d => !d.hopp)
    .forEach(d => {
      const t = d.timerMs;
      const slutt = d.rader.length ? hmUt(d.rader[d.rader.length - 1].ut, d.dato) : "";
      if (t > 10 * 60 * MIN) ut.push(`${navn(d)}: ${tidMs(t)} (over 10 timer)`);
      else if (t < 90 * MIN) ut.push(`${navn(d)}: bare ${tidMs(t)}`);
      if (slutt === "24:00") ut.push(`${navn(d)}: slutter 24:00, sjekk om utstempling mangler`);
      if (d.lunsjMin === 0 && t > 330 * MIN) ut.push(`${navn(d)}: ingen lunsj trukket (${tidMs(t)})`);
    });
  const iDag = dagNøkkel(new Date());
  const nk = perFraTil(per);
  Object.keys(lastMan().dager).forEach(k => {
    if (nøkSted(k) !== sted) return;
    const dn = nøkDato(k);
    const r = lastMan().dager[k];
    if (dn >= nk.fra && dn <= nk.til && dn < iDag && r.start && !r.slutt) ut.push(`${kortDato(dn)}: innstemplet ${r.start}, men ikke stemplet ut`);
  });
  const ak = lastMan().aktiv;
  if (ak && Date.now() - +new Date(ak.fra) > 24 * 60 * 60000) ut.push(`Prosjektstempling «${puTekst(ak)}» pågår fra ${kortDato(dagNøkkel(new Date(ak.fra)))} og er ikke avsluttet`);
  // Hverdager uten registrering (til og med i går)
  const har = new Set(dager.map(d => d.nøkkel));
  const mangler = [];
  for (let d = new Date(per.fra); d < per.til && dagNøkkel(d) < iDag; d = nesteDag(d)) {
    const dow = d.getDay();
    if (dow === 0 || dow === 6 || har.has(dagNøkkel(d))) continue;
    mangler.push(`${UKEDAG[dow]} ${dm(d)}`);
  }
  if (mangler.length) ut.push(`Hverdager uten registrering (${mangler.length}): ${mangler.slice(0, 6).join(", ")}${mangler.length > 6 ? " …" : ""}`);
  return ut;
}
// true = fortsett
async function sjekkAvvik(dager, sted, per) {
  const l = finnAvvik(dager, sted, per);
  if (!l.length) return true;
  const a = new GAlert();
  a.title = `Avvik funnet (${l.length})`;
  a.message = l.slice(0, 10).map(x => "• " + x).join("\n") + (l.length > 10 ? `\n… og ${l.length - 10} til` : "") + "\n\nRett det først, eller fortsett hvis alt stemmer.";
  a.addAction("Fortsett likevel");
  a.addCancelAction("Avbryt");
  return (await a.present()) === 0;
}
async function visAvvik(dager, sted, per) {
  const l = finnAvvik(dager, sted, per);
  await melding(l.length ? `Avvik (${l.length})` : "Ingen avvik", l.length ? l.map(x => "• " + x).join("\n") : "Fant ingenting uvanlig i perioden.");
}

// ---- Sammenligning med forrige innsendte periode ----
function forrigeLåst(sted, fra) {
  return alleLåsOppføringer()
    .filter(e => e.sted === sted && e.til < fra && e.sum && e.sum.timer !== null && e.dager)
    .sort((a, b) => (a.til < b.til ? 1 : -1))[0] || null;
}
const aktiveDager = e => Object.keys(e.dager || {}).filter(k => !e.dager[k].hopp).length;
function sistSendtTekst(sted) {
  const e = alleLåsOppføringer().filter(x => x.sted === sted && x.sum && x.sum.timer !== null && x.dager).sort((a, b) => (a.til < b.til ? 1 : -1))[0];
  if (!e) return "";
  const n = aktiveDager(e);
  return `Sist sendt: ${kortDato(e.fra)}–${kortDato(e.til)} · ${tidMs(e.sum.timer)} · ${n} dager${n ? " · snitt " + tidMs(e.sum.timer / n) : ""}`;
}
function sammenlignTekst(sted, fra, S, dager) {
  const e = forrigeLåst(sted, fra);
  if (!e) return "";
  const n = aktiveDager(e);
  const nå = dager.filter(d => !d.hopp).length;
  const diff = S.timer - e.sum.timer;
  const tegn = diff >= 0 ? "+" : "-";
  return `Forrige: ${tidMs(e.sum.timer)}, ${n} dager${n ? ", snitt " + tidMs(e.sum.timer / n) : ""} · denne ${tegn}${tidMs(Math.abs(diff))} (${nå} dager)`;
}
// ==== EKSTRA SLUTT

// ==== SYNK MED GITHUB START
// Delt repo (innst.synk.repo): bare prosjektdata. Egne filer per skriver, så ingen skriver til samme fil:
//   ansatt/linjer.json, ansatt/prosjekter.json, ansatt/svar.json   (skrives av scriptet)
//   sjef/forslag.json, sjef/notater.json, sjef/prosjekter.json, sjef/bilder/<id>.jpg   (skrives av nettsiden)
// Valgfritt privat repo (innst.synk.privatRepo): sikkerhetskopi av alle datafilene (timer, logg, låste perioder).
// Tokenet ligger i egen Keychain-nøkkel og tas ikke med i sikkerhetskopier.
const GH_TOKEN = "timereg_ghtoken";
const SYNKFIL = () => fm.joinPath(NOTATDIR(), "synk.json");
const SJEFBILDER = () => fm.joinPath(NOTATDIR(), "sjefbilder");
let synkData = null;
let synkSkitten = false;
function lastSynk() {
  if (synkData) return synkData;
  synkData = { sist: null, feil: null, hash: {}, sha: {}, forslag: [], notater: [], behandlet: {}, oppgaver: [], oppgStatus: {}, sjefStatus: {}, tilSjef: [] };
  try {
    if (fm.fileExists(SYNKFIL())) {
      const o = JSON.parse(fm.readString(SYNKFIL()));
      if (o && typeof o === "object") Object.assign(synkData, o);
    }
  } catch (e) {}
  return synkData;
}
function lagreSynkData() {
  if (LÅST_MODUS || TESTMODUS) return;
  try {
    if (!fm.fileExists(NOTATDIR())) fm.createDirectory(NOTATDIR(), true);
    fm.writeString(SYNKFIL(), JSON.stringify(lastSynk()));
  } catch (e) {}
}
const synkAktiv = innst =>
  !TESTMODUS && !LÅST_MODUS && !!(innst.synk && innst.synk.aktiv && innst.synk.eier && innst.synk.repo && Keychain.contains(GH_TOKEN));
const enkelHash = s => {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h + ":" + s.length;
};
const nyId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

// ---- GitHub-API (contents) ----
async function ghKall(innst, repo, metode, sti, body, rå) {
  const url = `https://api.github.com/repos/${innst.synk.eier}/${repo}/contents/${sti.split("/").map(encodeURIComponent).join("/")}`;
  const r = new Request(url);
  r.method = metode;
  r.timeoutInterval = 15;
  r.headers = {
    Authorization: "Bearer " + Keychain.get(GH_TOKEN),
    Accept: rå ? "application/vnd.github.raw+json" : "application/vnd.github+json",
    "User-Agent": "Timeregistrering",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (body) {
    r.body = JSON.stringify(body);
    r.headers["Content-Type"] = "application/json";
  }
  if (rå) {
    const d = await r.load();
    return { status: r.response ? r.response.statusCode : 0, data: d };
  }
  const t = await r.loadString();
  let json = null;
  try {
    json = JSON.parse(t);
  } catch (e) {}
  return { status: r.response ? r.response.statusCode : 0, json };
}
const ghFeil = x => `GitHub ${x.status}${x.json && x.json.message ? ": " + x.json.message : ""}`;
async function ghHent(innst, repo, sti) {
  const x = await ghKall(innst, repo, "GET", sti);
  if (x.status === 404) return null;
  if (x.status !== 200 || !x.json) throw new Error(ghFeil(x));
  const b64 = String(x.json.content || "").replace(/\s/g, "");
  return { sha: x.json.sha, tekst: Data.fromBase64String(b64).toRawString() };
}
async function ghHentBytes(innst, repo, sti) {
  const x = await ghKall(innst, repo, "GET", sti, null, true);
  if (x.status !== 200) throw new Error("GitHub " + x.status);
  return x.data;
}
async function ghSkriv(innst, repo, sti, tekst, melding) {
  const sd = lastSynk();
  const nøk = repo + "/" + sti;
  const put = sha => ghKall(innst, repo, "PUT", sti, Object.assign({ message: melding, content: Data.fromString(tekst).toBase64String() }, sha ? { sha } : {}));
  let x = await put(sd.sha[nøk]);
  if (x.status === 409 || x.status === 422 || (x.status === 404 && sd.sha[nøk])) {
    const g = await ghHent(innst, repo, sti);
    x = await put(g ? g.sha : undefined);
  }
  if ((x.status !== 200 && x.status !== 201) || !x.json || !x.json.content) throw new Error(ghFeil(x));
  sd.sha[nøk] = x.json.content.sha;
}
async function skrivHvisEndret(innst, repo, sti, tekst, melding) {
  const sd = lastSynk();
  const nøk = repo + "/" + sti;
  const h = enkelHash(tekst);
  if (sd.hash[nøk] === h) return false;
  await ghSkriv(innst, repo, sti, tekst, melding);
  sd.hash[nøk] = h;
  return true;
}

// ---- Egne data → delt repo ----
function sørgForIder() {
  const m = lastMan();
  let endret = false;
  Object.keys(m.dager).forEach(k =>
    (m.dager[k].linjer || []).forEach(l => {
      if (!l.id) {
        l.id = nyId();
        endret = true;
      }
    })
  );
  if (endret) lagreMan();
}
function byggDelt(innst) {
  sørgForIder();
  const navnAnsatt = (innst && innst.ansatt) || "Ansatt";
  const m = lastMan();
  const linjer = {};
  Object.keys(m.dager).forEach(k => {
    const dag = nøkDato(k);
    const ls = (m.dager[k].linjer || []).map(l => {
      const o = { id: l.id, p: l.p, u: l.u || "", b: l.b || "", min: l.min };
      if (l.just) o.var = l.just.var;
      if (l.fraSjef) o.sjef = true;
      o.av = typeof l.fraSjef === "string" ? l.fraSjef : l.fraSjef ? "Sjef" : navnAnsatt;
      return o;
    });
    if (ls.length) linjer[dag] = (linjer[dag] || []).concat(ls);
  });
  const prosjekter = m.prosjekter.map(p => ({ navn: p.navn, ref: p.ref || "", ferdig: !!p.ferdig, under: p.under || [] }));
  return { linjer, prosjekter, svar: lastSynk().behandlet };
}
// Bilder som er knyttet til et prosjekt deles med sjefen (kan slås av). Bilder uten prosjekt deles aldri.
// Prosjekter det er ført tid på denne dagen (nøkkel «sted|dag»). Felles notat og felles bilder deles under disse.
function dagsProsjekter(k) {
  const i = k.lastIndexOf("|");
  const ut = [];
  hentReg(k.slice(0, i), k.slice(i + 1)).linjer.forEach(l => {
    if (l.p && !ut.includes(l.p)) ut.push(l.p);
  });
  return ut;
}
function byggBilder(innst) {
  if (innst.synk && innst.synk.delBilder === false) return [];
  const navnAnsatt = innst.ansatt || "Ansatt";
  const ut = [];
  const n = lastNotater();
  Object.keys(n).forEach(k => {
    (n[k].bilder || []).forEach(b => {
      if (b && b.pf) return;
      if (b && b.id && b.p) ut.push({ id: b.id, dag: nøkDato(k), p: b.p, u: b.u || "", k: b.k || "", av: navnAnsatt, r: b.r || 0 });
      else if (b && b.id && b.f) dagsProsjekter(k).forEach(p => ut.push({ id: b.id, dag: nøkDato(k), p, u: "", k: b.k || "", av: navnAnsatt, r: b.r || 0 }));
    });
  });
  return ut;
}
// Prosjektnotater (ikke privat dagsnotat) deles på samme vilkår som bilder
function byggProsjektNotater(innst) {
  if (innst.synk && innst.synk.delBilder === false) return [];
  const navnAnsatt = innst.ansatt || "Ansatt";
  const ut = [];
  const n = lastNotater();
  Object.keys(n).forEach(k => {
    if (n[k].felles) dagsProsjekter(k).forEach(p => ut.push({ id: "f" + k.slice(k.lastIndexOf("|") + 1) + "-" + p.replace(/\W/g, "").slice(0, 12), dag: nøkDato(k), p, tekst: n[k].felles, av: navnAnsatt }));
    (n[k].pnotater || []).forEach(t => {
      if (t && t.id && t.p && t.t) ut.push({ id: t.id, dag: nøkDato(k), p: t.p, tekst: t.t, av: navnAnsatt });
    });
  });
  return ut;
}
function finnBildeEntry(id) {
  const n = lastNotater();
  for (const k of Object.keys(n)) {
    const e = (n[k].bilder || []).find(b => b.id === id);
    if (e) return { b: e, liste: n[k].bilder };
  }
  return null;
}
async function lastOppBilder(innst, bilder) {
  const sd = lastSynk();
  sd.bilderOppe = sd.bilderOppe || {};
  for (const b of bilder) {
    const rev = String(b.r || 0);
    const lagret = sd.bilderOppe[b.id];
    if (lagret === rev || (lagret === true && rev === "0")) continue;
    const e = finnBildeEntry(b.id);
    const sti = e ? bildeUtSti(e.b, e.liste) : bildeSti(b.id, false);
    if (!fm.fileExists(sti)) continue;
    const innhold = fm.read(sti).toBase64String();
    const rep = `ansatt/bilder/${b.id}.jpg`;
    const put = sha => ghKall(innst, innst.synk.repo, "PUT", rep, Object.assign({ message: "bilde " + b.id, content: innhold }, sha ? { sha } : {}));
    let r = await put();
    if (r.status === 422 || r.status === 409) {
      const g = await ghHent(innst, innst.synk.repo, rep);
      r = await put(g ? g.sha : undefined);
    }
    if (r.status === 200 || r.status === 201) sd.bilderOppe[b.id] = rev;
    else throw new Error(ghFeil(r));
  }
}

// ---- Sjefens data → lokalt ----
function slåSammenProsjekter(liste) {
  const m = lastMan();
  let endret = false;
  liste.forEach(x => {
    if (!x || !x.navn) return;
    let p = m.prosjekter.find(y => y.navn === x.navn);
    if (!p) {
      p = { navn: x.navn, sist: "", ref: x.ref || "", under: [], fraSjef: true };
      m.prosjekter.push(p);
      endret = true;
    }
    if (!Array.isArray(p.under)) p.under = [];
    (x.under || []).forEach(u => {
      if (u && !p.under.includes(u)) {
        p.under.push(u);
        endret = true;
      }
    });
  });
  if (endret) lagreMan();
}
async function hentFraSjef(innst) {
  const sd = lastSynk();
  const les = async sti => {
    const f = await ghHent(innst, innst.synk.repo, sti);
    if (!f) return [];
    const o = JSON.parse(f.tekst);
    return Array.isArray(o) ? o : [];
  };
  sd.forslag = await les("sjef/forslag.json");
  sd.notater = await les("sjef/notater.json");
  const pl = await les("sjef/prosjekter.json");
  await behandleProsjektHandlinger(pl);
  slåSammenProsjekter(pl.filter(x => x && !x.handling));
  sd.oppgaver = (await les("sjef/oppgaver.json")).filter(x => x && x.id);
  try {
    const sf = await ghHent(innst, innst.synk.repo, "sjef/oppgavestatus.json");
    const so = sf ? JSON.parse(sf.tekst) : {};
    sd.sjefStatus = so && typeof so === "object" && !Array.isArray(so) ? so : {};
  } catch (e) {}
  if (!fm.fileExists(SJEFBILDER())) fm.createDirectory(SJEFBILDER(), true);
  for (const n of sd.notater) {
    if (!n.bilde || !n.id) continue;
    const mål = fm.joinPath(SJEFBILDER(), n.id + ".jpg");
    if (fm.fileExists(mål)) continue;
    try {
      fm.write(mål, await ghHentBytes(innst, innst.synk.repo, `sjef/bilder/${n.id}.jpg`));
    } catch (e) {
      dbg("sjefbilde " + n.id + ": " + (e && e.message ? e.message : e));
    }
  }
}
// Handlinger fra sjefens nettside på prosjekter: ferdig, åpne igjen, start nytt med samme navn
async function behandleProsjektHandlinger(liste) {
  const sd = lastSynk();
  for (const x of liste) {
    if (!x || !x.id || !x.handling || !x.navn || sd.behandlet[x.id]) continue;
    const p = lastMan().prosjekter.find(y => y.navn === x.navn);
    try {
      if (x.handling === "ferdig") {
        if (p && !p.ferdig) await merkFerdig(x.navn, true);
      } else if (x.handling === "åpne") {
        if (p && p.ferdig) {
          p.ferdig = false;
          delete p.slutt;
          lagreMan();
        }
      } else if (x.handling === "nytt") {
        if (p && p.ferdig) nyttMedSammeNavn(x.navn);
      }
      sd.behandlet[x.id] = { status: "utført", tid: new Date().toISOString() };
    } catch (e) {
      dbg("prosjekthandling " + x.handling + ": " + (e && e.message ? e.message : e));
    }
  }
}
// Hemmelig ntfy-emne for push-varsler fra sjefen. Lages én gang og deles via ansatt/varsel.json i det private delte repoet.
function ntfyEmne(innst) {
  innst.synk = innst.synk || {};
  if (!innst.synk.ntfy) {
    const t = "abcdefghijklmnopqrstuvwxyz0123456789";
    let s = "mobelstopp-";
    for (let i = 0; i < 20; i++) s += t[Math.floor(Math.random() * t.length)];
    innst.synk.ntfy = s;
    lagreInnst(innst);
  }
  return innst.synk.ntfy;
}
const åpneOppgaver = () => lastSynk().oppgaver.filter(o => !lastSynk().oppgStatus[o.id] && !(lastSynk().sjefStatus || {})[o.id]);
function oppgaverTilGrupper(c) {
  const ls = åpneOppgaver();
  if (!ls.length) return c;
  c.grupper = [{ tittel: `Oppgaver fra sjef (${ls.length})`, knapper: ls.map(o => ["oppg", o.p || o.tekst || "Oppgave", [o.u, o.p ? o.tekst : "", o.frist ? "frist " + o.frist : ""].filter(Boolean).join(" · ") || "trykk for å åpne", true, o.id]) }].concat(c.grupper || []);
  return c;
}
async function oppgaveMeny(innst, id, sted) {
  const o = lastSynk().oppgaver.find(x => x.id === id);
  if (!o) return;
  const a = new GAlert();
  a.title = o.p ? `${o.p}${o.u ? " › " + o.u : ""}` : "Oppgave";
  a.message = [o.p || !o.tekst ? o.tekst : o.tekst, o.frist ? "Frist: " + o.frist : "", o.av ? "Fra " + o.av : ""].filter(Boolean).join("\n");
  if (o.p) a.addAction("Start prosjektet nå");
  a.addAction("Merk som utført");
  const v = await sheetMedAvbryt(a, o.p ? 2 : 1, "Lukk");
  if (v < 0) return;
  if (o.p && v === 0) {
    await byttProsjekt(sted, { prosjekt: { p: o.p, u: o.u || "" }, spør: false, stille: true });
    return;
  }
  lastSynk().oppgStatus[id] = { status: "utført", tid: new Date().toISOString() };
  lagreSynkData();
  synkSkitten = true;
}
// Oppgave til sjefen: ligger på nettsiden hans (ingen push)
async function oppgaveTilSjef(innst) {
  const a = new GAlert();
  a.title = "Oppgave til sjef";
  a.message = "Vises på sjefens nettside. Prosjekt og frist er valgfritt.";
  a.addTextField("Oppgave", "");
  a.addTextField("Prosjekt (valgfritt)", "");
  a.addTextField("Frist ÅÅÅÅ-MM-DD (valgfritt)", "");
  a.addAction("Legg inn");
  a.addCancelAction("Avbryt");
  if ((await a.present()) < 0) return;
  const tekst = a.textFieldValue(0).trim();
  if (!tekst) return;
  const p = a.textFieldValue(1).trim();
  const frist = a.textFieldValue(2).trim();
  const sd = lastSynk();
  sd.tilSjef = (sd.tilSjef || []).concat([{ id: nyId(), p, u: "", tekst, frist, av: (innst && innst.ansatt) || "Ansatt", tid: new Date().toISOString() }]);
  lagreSynkData();
  synkSkitten = true;
  await synkHvisSkitten(innst);
  await melding("Lagt inn", "Oppgaven ligger nå på sjefens nettside.");
}
async function varselInnstillinger(innst) {
  const emne = ntfyEmne(innst);
  const a = new GAlert();
  a.title = "Varsel fra sjef (ntfy)";
  a.message = `1. Installer appen «ntfy» (gratis).\n2. Trykk + og abonner på dette emnet (tjener ntfy.sh):\n\n${emne}\n\nNår sjefen tildeler deg et prosjekt eller en oppgave, får du push. Ikke del emnenavnet.`;
  a.addAction("Kopier emnenavn");
  a.addAction("Send testvarsel");
  const v = await sheetMedAvbryt(a, 2, "Tilbake");
  if (v === 0) {
    Pasteboard.copy(emne);
    await melding("Kopiert", "Emnenavnet er kopiert.");
  } else if (v === 1) {
    try {
      const r = new Request("https://ntfy.sh/");
      r.method = "POST";
      r.headers = { "Content-Type": "application/json" };
      r.body = JSON.stringify({ topic: emne, title: "Testvarsel", message: "Varsel fra Timeregistrering virker." });
      await r.loadJSON();
      await melding("Sendt", "Testvarselet er sendt. Kommer det ikke fram, sjekk abonnementet i ntfy.");
    } catch (e) {
      await melding("Feilet", String(e && e.message ? e.message : e));
    }
  }
}
const sjefNotater = (dag, p) => lastSynk().notater.filter(n => n.dag === dag && (!p || !n.p || n.p === p));
function sjefBildeB64(id) {
  try {
    const sti = fm.joinPath(SJEFBILDER(), id + ".jpg");
    return fm.fileExists(sti) ? fm.read(sti).toBase64String() : null;
  } catch (e) {
    return null;
  }
}

// ---- Privat sikkerhetskopi ----
async function synkPrivat(innst) {
  const repo = innst.synk.privatRepo;
  if (!repo) return;
  const navn = innst.synk.navn || "ansatt";
  for (const f of BACKUPFILER) {
    const sti = fm.joinPath(NOTATDIR(), f);
    if (!fm.fileExists(sti)) continue;
    const t = fm.readString(sti);
    if (t && t.length > 1) await skrivHvisEndret(innst, repo, "data/" + f, t, `sikkerhetskopi ${navn} ${dagNøkkel(new Date())}`);
  }
}
async function gjenopprettFraPrivat(innst) {
  if (!innst.synk || !innst.synk.privatRepo || !Keychain.contains(GH_TOKEN)) return melding("Ikke satt opp", "Legg inn privat repo og token under Synk med GitHub.");
  const a = new GAlert();
  a.title = "Gjenopprette fra privat repo?";
  a.message = "Datafilene (logg, låste perioder, registreringer, notater, stedsnavn) hentes fra det private repoet og erstatter filene på telefonen.";
  a.addDestructiveAction("Gjenopprett");
  a.addCancelAction("Avbryt");
  if ((await a.present()) !== 0) return;
  let n = 0;
  try {
    for (const f of BACKUPFILER) {
      const g = await ghHent(innst, innst.synk.privatRepo, "data/" + f);
      if (!g) continue;
      const m = fm.joinPath(NOTATDIR(), f);
      if (fm.fileExists(m)) fm.remove(m);
      fm.writeString(m, g.tekst);
      n++;
    }
  } catch (e) {
    return melding("Feilet", String(e && e.message ? e.message : e));
  }
  logg = null;
  låste = null;
  manuellData = null;
  notater = null;
  perioder = null;
  stedsnavn = null;
  synkData = null;
  await melding("Gjenopprettet", `${n} fil(er) hentet. Lukk og åpne scriptet på nytt.`);
}

// ---- Hovedsynk ----
let SYNKLØFTE = null;
// Sider som endrer synkede data venter til en pågående bakgrunnssynk er ferdig
async function ventSynk() {
  if (SYNKLØFTE) {
    try {
      await SYNKLØFTE;
    } catch (e) {}
  }
}
async function synkNå(innst) {
  if (!synkAktiv(innst)) return false;
  await ventSynk();
  const løfte = synkNåInn(innst);
  SYNKLØFTE = løfte;
  try {
    return await løfte;
  } finally {
    if (SYNKLØFTE === løfte) SYNKLØFTE = null;
  }
}
async function synkNåInn(innst) {
  const sd = lastSynk();
  synkSkitten = false; // endringer mens synken pågår setter den på nytt og tas med neste gang
  try {
    await hentFraSjef(innst);
    const d = byggDelt(innst);
    const bilder = byggBilder(innst);
    await lastOppBilder(innst, bilder);
    const msg = `synk ${innst.synk.navn || "ansatt"} ${dagNøkkel(new Date())}`;
    await skrivHvisEndret(innst, innst.synk.repo, "ansatt/linjer.json", JSON.stringify(d.linjer, null, 1), msg);
    await skrivHvisEndret(innst, innst.synk.repo, "ansatt/prosjekter.json", JSON.stringify(d.prosjekter, null, 1), msg);
    await skrivHvisEndret(innst, innst.synk.repo, "ansatt/bilder.json", JSON.stringify(bilder, null, 1), msg);
    await skrivHvisEndret(innst, innst.synk.repo, "ansatt/prosjektnotater.json", JSON.stringify(byggProsjektNotater(innst), null, 1), msg);
    await skrivHvisEndret(innst, innst.synk.repo, "ansatt/svar.json", JSON.stringify(d.svar, null, 1), msg);
    await skrivHvisEndret(innst, innst.synk.repo, "ansatt/oppgaver.json", JSON.stringify(sd.oppgStatus || {}, null, 1), msg);
    await skrivHvisEndret(innst, innst.synk.repo, "ansatt/sjefoppgaver.json", JSON.stringify(sd.tilSjef || [], null, 1), msg);
    await skrivHvisEndret(innst, innst.synk.repo, "ansatt/varsel.json", JSON.stringify({ ntfy: ntfyEmne(innst) }), msg);
    await synkOrdrer(innst);
    await synkPrivat(innst);
    sd.sist = new Date().toISOString();
    sd.feil = null;
    lagreSynkData();
    return true;
  } catch (e) {
    synkSkitten = true;
    sd.feil = String(e && e.message ? e.message : e);
    dbg("synk feilet: " + sd.feil);
    lagreSynkData();
    return false;
  }
}
// Kalles etter handlinger: synker bare hvis noe er endret siden sist
async function synkHvisSkitten(innst) {
  if (synkAktiv(innst) && synkSkitten) await synkNå(innst);
}

// ---- Forslag fra sjef ----
const ventendeForslag = () => lastSynk().forslag.filter(f => f && f.id && !lastSynk().behandlet[f.id]);
function forslagTekst(f) {
  const d = kortDato(f.dag);
  const pu = `${f.p}${f.u ? " › " + f.u : ""}`;
  if (f.type === "ny") return `${d} · Ny: ${pu} ${tidTekst(f.til)}${f.b ? " · " + f.b : ""}`;
  if (f.type === "slett") return `${d} · Slett: ${pu} (${tidTekst(f.fra)})`;
  return `${d} · ${pu}: ${tidTekst(f.fra)} → ${tidTekst(f.til)}`;
}
// Dagens nøkler (sted|dag) for en dato; foretrekker sisteJobb
function regNøklerForDag(dag, innst) {
  const ks = Object.keys(lastMan().dager).filter(k => nøkDato(k) === dag);
  const sted = innst.sisteJobb;
  if (sted && !ks.includes(regNøkkel(sted, dag))) ks.push(regNøkkel(sted, dag));
  return ks;
}
function låstDag(dag, sted) {
  return alleLåsOppføringer().find(e => e.låst && e.sted === sted && e.fra <= dag && dag <= e.til) || null;
}
// Gjør endringen. Returnerer { ok, grunn }
function brukForslag(f, innst) {
  const ks = regNøklerForDag(f.dag, innst);
  const nåTid = new Date().toISOString();
  if (f.type === "ny") {
    const sted = innst.sisteJobb || (ks[0] ? nøkSted(ks[0]) : "");
    if (!sted) return { ok: false, grunn: "Ingen jobb valgt" };
    const l = låstDag(f.dag, sted);
    if (l) return { ok: false, grunn: `Dagen ligger i en låst periode (sendt ${låsDato(l)}). Lås opp perioden først.`, vent: true };
    const reg = hentReg(sted, f.dag);
    reg.linjer.push({ id: nyId(), p: f.p, u: f.u || "", b: f.b || "", min: f.til, fraSjef: f.av || "sjef" });
    settReg(sted, f.dag, reg);
    return { ok: true };
  }
  for (const k of ks) {
    const sted = nøkSted(k);
    const reg = hentReg(sted, f.dag);
    let i = reg.linjer.findIndex(l => l.id && l.id === f.linjeId);
    if (i < 0) i = reg.linjer.findIndex(l => l.p === f.p && (l.u || "") === (f.u || "") && l.min === f.fra);
    if (i < 0) continue;
    const l = låstDag(f.dag, sted);
    if (l) return { ok: false, grunn: `Dagen ligger i en låst periode (sendt ${låsDato(l)}). Lås opp perioden først.`, vent: true };
    if (f.type === "slett") reg.linjer.splice(i, 1);
    else {
      const x = reg.linjer[i];
      x.just = { var: (x.just && x.just.var) || x.min, av: f.av || "sjef", tid: nåTid };
      x.min = f.til;
      if (f.b !== undefined && f.b !== null && f.b !== "") x.b = f.b;
    }
    settReg(sted, f.dag, reg);
    return { ok: true };
  }
  return { ok: false, grunn: "Fant ikke linjen (den er endret eller slettet)." };
}
async function avgjørForslag(f, godkjenn, innst) {
  const sd = lastSynk();
  if (godkjenn) {
    const r = brukForslag(f, innst);
    if (r.ok) sd.behandlet[f.id] = { status: "godkjent", tid: new Date().toISOString() };
    else if (r.vent) {
      await melding("Kan ikke godkjennes ennå", r.grunn);
      return false;
    } else sd.behandlet[f.id] = { status: "avslått", tid: new Date().toISOString(), grunn: r.grunn };
  } else sd.behandlet[f.id] = { status: "avslått", tid: new Date().toISOString() };
  lagreSynkData();
  synkSkitten = true;
  return true;
}
async function forslagMeny(innst) {
  await ventSynk();
  for (;;) {
    const l = ventendeForslag();
    if (!l.length) {
      await melding("Ingen forslag", "Det er ingen ubehandlede forslag fra sjefen.");
      return;
    }
    const a = new GAlert();
    a.title = `Forslag fra sjef (${l.length})`;
    a.message = "Trykk på et forslag for å godkjenne eller avslå. Timene dine endres først når du godkjenner.";
    l.forEach(f => a.addAction(forslagTekst(f)));
    a.addAction(`Godkjenn alle (${l.length})`);
    const v = await sheetMedAvbryt(a, l.length + 1, "Lukk");
    if (v < 0) break;
    if (v === l.length) {
      for (const f of l) await avgjørForslag(f, true, innst);
      continue;
    }
    const f = l[v];
    const b = new GAlert();
    b.title = forslagTekst(f);
    b.message = `Fra ${f.av || "sjef"}${f.tid ? " " + dmy(new Date(f.tid)) : ""}${f.kommentar ? "\n\n«" + f.kommentar + "»" : ""}`;
    b.addAction("Godkjenn");
    b.addDestructiveAction("Avslå");
    const w = await sheetMedAvbryt(b, 2, "Tilbake");
    if (w === 0) await avgjørForslag(f, true, innst);
    else if (w === 1) await avgjørForslag(f, false, innst);
  }
  await synkHvisSkitten(innst);
}

// ---- Innstillinger ----
async function synkInnstillinger(innst) {
  for (;;) {
    const s = innst.synk || {};
    const sd = lastSynk();
    const a = new GAlert();
    a.title = "Synk med GitHub";
    a.message =
      `${s.aktiv ? "På" : "Av"} · ${s.eier && s.repo ? s.eier + "/" + s.repo : "ikke satt opp"}${s.privatRepo ? "\nPrivat kopi: " + s.privatRepo : ""}` +
      `\nToken: ${Keychain.contains(GH_TOKEN) ? "lagret" : "mangler"}` +
      `${sd.sist ? "\nSist synket: " + dmy(new Date(sd.sist)) + " " + hm(new Date(sd.sist)) : ""}${sd.feil ? "\nSiste feil: " + sd.feil : ""}`;
    a.addAction("Sett opp repo og token …");
    a.addAction(s.aktiv ? "Slå av synk" : "Slå på synk");
    a.addAction("Synk nå");
    a.addAction("Gjenopprett fra privat repo …");
    a.addAction(`Del prosjektbilder og -notater med sjef: ${s.delBilder === false ? "av" : "på"} – trykk for å bytte`);
    a.addAction("Varsel fra sjef (ntfy) …");
    const v = await sheetMedAvbryt(a, 6, "Tilbake");
    if (v < 0) return;
    if (v === 0) {
      const b = new GAlert();
      b.title = "Repo og token";
      b.message = "Delt repo = prosjektdata som sjefen også bruker. Privat repo = din egen sikkerhetskopi (valgfritt). Tokenet trenger lese og skrive til innhold i repoene.";
      b.addTextField("GitHub-bruker eller organisasjon", s.eier || "");
      b.addTextField("Delt repo (prosjekt)", s.repo || "mobelstopp-prosjekt");
      b.addTextField("Privat repo (kopi, valgfritt)", s.privatRepo || "");
      b.addTextField("Ditt navn i synken", s.navn || "ansatt");
      b.addSecureTextField("Token (la stå tom for å beholde)", "");
      b.addAction("Lagre");
      b.addCancelAction("Avbryt");
      if ((await b.present()) !== 0) continue;
      const t = i => b.textFieldValue(i).trim();
      innst.synk = Object.assign({}, s, { eier: t(0), repo: t(1), privatRepo: t(2), navn: t(3) || "ansatt" });
      const tok = t(4);
      if (tok) Keychain.set(GH_TOKEN, tok);
      lagreInnst(innst);
    } else if (v === 1) {
      innst.synk = Object.assign({}, s, { aktiv: !s.aktiv });
      lagreInnst(innst);
    } else if (v === 2) {
      if (!synkAktiv(innst)) {
        await melding("Synk er ikke på", "Sett opp repo og token, og slå på synk først.");
        continue;
      }
      const ok = await synkNå(innst);
      await melding(ok ? "Synket" : "Synk feilet", ok ? `Ferdig. ${ventendeForslag().length} forslag venter.` : lastSynk().feil || "Ukjent feil");
    } else if (v === 3) await gjenopprettFraPrivat(innst);
    else if (v === 4) {
      innst.synk = Object.assign({}, s, { delBilder: s.delBilder === false });
      lagreInnst(innst);
    } else if (v === 5) await varselInnstillinger(innst);
  }
}
// ==== SYNK MED GITHUB SLUTT

// ==== STEMPLING VIA SNARVEI → GITHUB (stempel/) START
// Snarveien legger en liten fil i det private repoet: stempel/<tid>-<handling>.json
//   {"h":"start|slutt|bytt","t":"08:15","p":"Prosjekt","u":"Under","sted":"Jobb"}   (d og t kan utelates: da brukes filnavnet)
// Appen henter filene ved oppstart, stempler stille (egne stemplinger i appen vinner) og sletter dem.
async function listStempel(innst) {
  const x = await ghKall(innst, innst.synk.privatRepo, "GET", "stempel");
  if (x.status === 404) return [];
  if (x.status !== 200 || !Array.isArray(x.json)) throw new Error(ghFeil(x));
  return x.json.filter(f => f.type === "file" && /\.json$/.test(f.name)).sort((a, b) => (a.name < b.name ? -1 : 1));
}
function bruksStempel(innst, s, filnavn) {
  // Dato og klokkeslett kan utelates: da brukes tidspunktet i filnavnet (åååå-MM-ddTHH-mm-ss)
  const fn = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})/.exec(filnavn || "");
  const d = String(s.d || (fn ? fn[1] : ""));
  const t = String(s.t || (fn ? fn[2] + ":" + fn[3] : "")).replace(/^(\d{1,2})[.,](\d{2})$/, "$1:$2");
  const dm_ = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d);
  const tm = /^(\d{1,2}):(\d{2})$/.exec(t);
  if (!dm_ || !tm) return "ugyldig dato/tid";
  const tid = new Date(+dm_[1], +dm_[2] - 1, +dm_[3], +tm[1], +tm[2]);
  const hh = hm(tid);
  const sted = s.sted || innst.sisteJobb || (innst.steder[0] && innst.steder[0].navn);
  if (!sted) return "ingen sted";
  const h = String(s.h || "").toLowerCase();
  const pu = s.p && !/^(ingen|nei|-)$/i.test(s.p) ? { p: s.p, u: s.u || "" } : null;
  const reg = hentReg(sted, d);
  if (h === "start" || h === "inn") {
    // Har du allerede en start den dagen, beholdes den
    if (!reg.start) reg.start = hh;
    if (reg.slutt && tilMin(reg.slutt) <= tilMin(reg.start)) reg.slutt = "";
    settReg(sted, d, reg);
    if (pu) {
      lukkAktiv(tid);
      startAktiv(sted, tid, pu);
    }
  } else if (h === "slutt" || h === "ut") {
    lukkAktiv(tid);
    const r2 = hentReg(sted, d);
    r2.slutt = hh;
    settReg(sted, d, r2);
  } else if (h === "bytt" || h === "prosjekt") {
    lukkAktiv(tid);
    const r2 = hentReg(sted, d);
    if (!r2.start) {
      r2.start = hh;
      settReg(sted, d, r2);
    }
    if (pu) startAktiv(sted, tid, pu);
  } else return "ukjent handling «" + h + "»";
  return null;
}
// Gir antall stemplinger som ble brukt. Kaster aldri feil; feil logges.
async function behandleStempler(innst) {
  if (!synkAktiv(innst) || !innst.synk.privatRepo || !Keychain.contains(GH_TOKEN)) return 0;
  const sd = lastSynk();
  sd.stemplet = sd.stemplet || {};
  let brukt = 0;
  try {
    const liste = await Promise.race([listStempel(innst), pause(4000).then(() => null)]);
    if (!liste || !liste.length) return 0;
    for (const f of liste) {
      try {
        if (!sd.stemplet[f.name]) {
          const g = await ghHent(innst, innst.synk.privatRepo, "stempel/" + f.name);
          if (!g) continue;
          let s = null;
          try {
            s = JSON.parse(g.tekst.replace(/[\u201c\u201d\u201e]/g, '"'));
          } catch (e) {}
          const feil = s ? bruksStempel(innst, s, f.name) : "ugyldig JSON";
          sd.stemplet[f.name] = feil ? "feil: " + feil : "ok";
          if (feil) dbg(`stempel ${f.name}: ${feil}`);
          else {
            brukt++;
            dbg(`stempel ${f.name}: brukt`);
          }
          lagreSynkData();
        }
        const d = await ghKall(innst, innst.synk.privatRepo, "DELETE", "stempel/" + f.name, { message: "stempel behandlet " + f.name, sha: f.sha });
        if (d.status !== 200 && d.status !== 404) dbg("kunne ikke slette stempel " + f.name + ": " + ghFeil(d));
      } catch (e) {
        dbg("stempel " + f.name + " feilet: " + (e && e.message ? e.message : e));
      }
    }
    const nøkler = Object.keys(sd.stemplet);
    if (nøkler.length > 200) nøkler.sort().slice(0, nøkler.length - 200).forEach(k => delete sd.stemplet[k]);
    if (brukt) {
      synkSkitten = true;
      lagreSynkData();
    }
  } catch (e) {
    dbg("stempler feilet: " + (e && e.message ? e.message : e));
  }
  return brukt;
}
async function stemplerHjelp(innst) {
  const s = innst.synk || {};
  const repo = s.eier && s.privatRepo ? `${s.eier}/${s.privatRepo}` : "<eier>/<privat repo>";
  await melding(
    "Stemple via Snarveier uten å åpne appen",
    `Snarveien legger en liten fil i ${repo} under stempel/. Neste gang du åpner Timeregistrering, hentes den og stemplingen legges inn med riktig klokkeslett. Dine egne stemplinger i appen går alltid foran.\n\nSnarvei (Hent innhold fra URL):\nURL: https://api.github.com/repos/${repo}/contents/stempel/TS-start.json\nMetode: PUT\nHoder: Authorization = Bearer <token>, Accept = application/vnd.github+json, X-GitHub-Api-Version = 2022-11-28\nBody (JSON): message = «stempel», content = Base64 av:\n{"h":"start","t":"07:30","p":"Hotell","u":"Gardiner"}\n\nTS = Gjeldende dato i formatet åååå-MM-dd'T'HH-mm-ss. «t» er klokkeslettet du vil registrere; utelat det for å bruke nåtid. h kan være start, slutt eller bytt. p og u er valgfrie.\n\nBruk et eget fine-grained token som bare gir lese- og skrivetilgang (Contents) til det private repoet. Gi aldri bort snarveien med token i.`
  );
}
// ==== STEMPLING VIA SNARVEI → GITHUB SLUTT


// ==== BRUKERFLATE (Scriptable)
const fm = FileManager.local();
const TESTFLAGG = "timereg_testmodus";
const NØKKEL = () => (TESTMODUS ? "timereg_v1_test" : "timereg_v1");

function lastInnst() {
  let o = {};
  try {
    if (Keychain.contains(NØKKEL())) o = JSON.parse(Keychain.get(NØKKEL()));
    else if (TESTMODUS && Keychain.contains("timereg_v1")) o = JSON.parse(Keychain.get("timereg_v1")); // testinnstillinger starter som kopi
  } catch (e) {}
  if (o.bokmerke === "Tidslinje") o.bokmerke = "Tromsø Møbelstopp";
  return Object.assign(
    { interaktiv: false, ansatt: "", stilling: "", sats: 0, timerMnd: 162.5, overtidFaktor: 1.5, lunsjMin: 30, avrund: 15, hjem: null, steder: [],
      bokmerke: "Tromsø Møbelstopp", datafil: "Tidslinje.json", autoÅpne: true, lagreFast: true, forhåndsvis: true },
    o
  );
}
const lagreInnst = i => {
  if (LÅST_MODUS) return;
  Keychain.set(NØKKEL(), JSON.stringify(i));
};
const tall = (s, standard) => {
  const n = parseFloat(String(s).replace(",", "."));
  return isNaN(n) ? standard : n;
};

// Viser en liste med eget «Avbryt»-valg, slik at trykk utenfor listen ikke kan henge scriptet.
// antall = antall egne valg. Returnerer -1 ved avbrudd.
// Fra snarvei/automasjon havner bunnarket (presentSheet) ofte utenfor skjermen: bruk vanlig midtstilt dialog da
let SNARVEI = false;
const visSheet = a => (SNARVEI ? a.present() : a.presentSheet());
async function sheetMedAvbryt(a, antall, tekst) {
  a.addAction("Avbryt");
  a.addCancelAction(tekst || "Lukk");
  const v = await visSheet(a);
  return v < 0 || v >= antall ? -1 : v;
}

async function melding(tittel, tekst) {
  const a = new GAlert();
  a.title = tittel;
  a.message = tekst || "";
  a.addAction("OK");
  await a.present();
}

const navnCache = {};
async function adresseFor(loc) {
  const k = `${loc.lat.toFixed(4)},${loc.lon.toFixed(4)}`;
  if (navnCache[k]) return navnCache[k];
  let n = k;
  try {
    const r = await Location.reverseGeocode(loc.lat, loc.lon, "nb_NO");
    if (r && r[0]) {
      const x = r[0];
      const gate = [x.thoroughfare, x.subThoroughfare].filter(Boolean).join(" ");
      const navnDel = x.name && !gate.includes(x.name) && !x.name.includes(gate) ? x.name : "";
      n = [navnDel, gate, x.locality].filter(Boolean).join(", ") || k;
    }
  } catch (e) {}
  return (navnCache[k] = n);
}
async function navnFor(loc, innst) {
  if (innst.hjem && dist(innst.hjem, loc) <= RADIUS_HJEM) return "hjemme";
  const al = aliasFor(loc);
  if (al) return al;
  return await adresseFor(loc);
}

async function velgPeriode() {
  const nå = new Date();
  const iDag = dagStart(nå);
  // Siste innsendte periode (fra innsendingsloggen) og perioden som kommer etter den
  const sendt = lastLogg()
    .filter(e => e.fra && e.til)
    .sort((x, y) => (x.til < y.til ? -1 : x.til > y.til ? 1 : x.sendt < y.sendt ? -1 : 1));
  const sist = sendt.length ? sendt[sendt.length - 1] : null;
  const nøkTilDato = k => new Date(+k.slice(0, 4), +k.slice(5, 7) - 1, +k.slice(8, 10));
  const valg = [];
  const lagrede = Object.keys(lastPerioder())
    .map(k => ({ k, e: lastPerioder()[k] }))
    .filter(x => x.e && x.e.lagret)
    .sort((x, y) => (x.e.lagret < y.e.lagret ? 1 : -1));
  const sistBrukt = lagrede.length ? lagrede[0].k.split("|") : null; // [sted, fra, til]
  if (sistBrukt && !(sist && sist.fra === sistBrukt[1] && sist.til === sistBrukt[2])) {
    const fraD = nøkTilDato(sistBrukt[1]);
    const tilD = nøkTilDato(sistBrukt[2]);
    valg.push({ t: `Sist brukte periode (${kortDato(sistBrukt[1])}–${kortDato(sistBrukt[2])})`, f: () => ({ fra: fraD, til: nesteDag(tilD), sett: true }) });
  }
  if (sist) {
    const fraD = nøkTilDato(sist.fra);
    const tilD = nøkTilDato(sist.til);
    valg.push({ t: `Siste innsendte periode (${kortDato(sist.fra)}–${kortDato(sist.til)})`, f: () => ({ fra: fraD, til: nesteDag(tilD), sett: true }) });
    if (dagStart(nesteDag(tilD)) <= iDag) valg.push({ t: `Ny periode siden sist (${dmy(nesteDag(tilD))} → i dag)`, f: () => ({ fra: nesteDag(tilD), til: nesteDag(iDag) }) });
  }
  valg.push({ t: "Denne måneden", f: () => ({ fra: new Date(nå.getFullYear(), nå.getMonth(), 1), til: nesteDag(iDag) }) });
  valg.push({ t: "Forrige måned", f: () => ({ fra: new Date(nå.getFullYear(), nå.getMonth() - 1, 1), til: new Date(nå.getFullYear(), nå.getMonth(), 1) }) });
  valg.push({ t: "Siste 30 dager", f: () => ({ fra: new Date(iDag.getFullYear(), iDag.getMonth(), iDag.getDate() - 29), til: nesteDag(iDag) }) });
  valg.push({ t: "Velg datoer", f: null });
  valg.push({ t: "Feilsøking (logg fra forrige gang)", f: "feil" });
  let v;
  for (;;) {
    const a = new GAlert();
    a.title = "Hvilken periode?";
    valg.forEach(x => a.addAction(x.t));
    v = await sheetMedAvbryt(a, valg.length, "Avbryt");
    if (v < 0) return null;
    if (valg[v].f === "feil") await feilsøking(lastInnst());
    else break;
  }
  if (typeof valg[v].f === "function") return valg[v].f();
  try {
    const d1 = new DatePicker();
    d1.initialDate = new Date(nå.getFullYear(), nå.getMonth(), 1);
    const f = await d1.pickDate();
    const d2 = new DatePicker();
    d2.initialDate = iDag;
    const t = await d2.pickDate();
    return { fra: dagStart(f), til: nesteDag(dagStart(t)) };
  } catch (e) {
    return null;
  }
}

async function velgJobb(innst, klynger) {
  const a = new GAlert();
  a.title = "Hvilket sted skal jeg sjekke?";
  innst.steder.forEach(s => a.addAction(s.navn));
  a.addAction("Velg nytt sted på kart");
  const i = await sheetMedAvbryt(a, innst.steder.length + 1, "Avbryt");
  if (i < 0) return null;
  if (i < innst.steder.length) return innst.steder[i];
  const loc = await velgPåKart(klynger, "arbeidsstedet", RADIUS_JOBB);
  if (!loc) return null;
  const nm = new GAlert();
  nm.title = "Navn på stedet";
  nm.message = "Brukes i timelisten";
  nm.addTextField("f.eks. Jobb", "");
  nm.addAction("Lagre");
  await nm.present();
  const navn = nm.textFieldValue(0).trim() || "Jobb";
  const sted = { navn, lat: loc.lat, lon: loc.lon };
  innst.steder = innst.steder.filter(s => s.navn !== navn).concat([sted]);
  lagreInnst(innst);
  return sted;
}

async function velgHjem(innst, klynger) {
  await melding("Hvor er hjemmet ditt?", "Velg hjem på kartet. Det lagres, så du slipper å velge det igjen. Brukes til å se når du reiser via et annet sted før jobb.");
  const loc = await velgPåKart(klynger, "hjemmet ditt", RADIUS_HJEM);
  if (loc) {
    innst.hjem = { lat: loc.lat, lon: loc.lon };
    lagreInnst(innst);
  }
  return innst.hjem;
}

async function redigerPersonalia(innst) {
  const a = new GAlert();
  a.title = "Navn, sats og timer";
  a.message = "Timer i måneden og lunsj kan også endres i regnearket.";
  a.addTextField("Ansatt", innst.ansatt);
  a.addTextField("Stilling", innst.stilling);
  a.addTextField("Timesats (kr)", innst.sats ? String(innst.sats) : "");
  a.addTextField("Timer i måneden (f.eks. 162,5)", String(innst.timerMnd).replace(".", ","));
  a.addTextField("Standard lunsj (min)", String(innst.lunsjMin));
  a.addTextField("Avrund til (min)", String(innst.avrund));
  a.addAction("Lagre");
  a.addCancelAction("Avbryt");
  if ((await a.present()) < 0) return;
  innst.ansatt = a.textFieldValue(0).trim();
  innst.stilling = a.textFieldValue(1).trim();
  innst.sats = tall(a.textFieldValue(2), 0);
  innst.timerMnd = tall(a.textFieldValue(3), 162.5);
  innst.lunsjMin = Math.max(0, Math.round(tall(a.textFieldValue(4), 30)));
  innst.avrund = Math.max(1, Math.round(tall(a.textFieldValue(5), 15)));
  lagreInnst(innst);
}

async function feilsøking(innst) {
  const logg2 = fm.joinPath(NOTATDIR(), "debug.txt");
  for (;;) {
    const a = new GAlert();
    a.title = "Feilsøking";
    a.message = `Fast mappe:\n${fastMappe(innst)}\n\nData (notater, bilder, logg):\n${NOTATDIR()}`;
    a.addAction("Åpne feillogg");
    a.addAction("Kopier feillogg (for å lime inn i chat)");
    a.addAction("Kopier stiene");
    const v = await sheetMedAvbryt(a, 3, "Tilbake");
    if (v < 0) return;
    if (v === 2) {
      Pasteboard.copyString(`${fastMappe(innst)}\n${NOTATDIR()}`);
      continue;
    }
    if (!fm.fileExists(logg2)) {
      await melding("Ingen logg ennå", "Feilloggen opprettes når du har brukt oversikten.");
      continue;
    }
    if (v === 0) await QuickLook.present(logg2, false);
    else Pasteboard.copyString(fm.readString(logg2));
  }
}

// Innstillinger som en enkel meny (ikke ett stort skjema), så alle valg er lette å treffe
async function redigerInnstillinger(innst, klynger) {
  for (;;) {
    const a = new GAlert();
    a.title = "Innstillinger";
    a.addAction("Navn, sats og timer …");
    a.addAction("Velg hjem på nytt");
    a.addAction("Stedsnavn …");
    a.addAction("Fil- og mappevalg");
    a.addAction("Sikkerhetskopi");
    a.addAction("Feilsøking (stier og logg)");
    a.addAction(`Visning: ${innst.enkelVisning ? "enkle menyer" : "grafisk"} – trykk for å bytte`);
    a.addAction(`Kart i privat PDF: ${innst.kartIPdf === false ? "av" : "på"} – trykk for å bytte`);
    a.addAction(`Påminnelse om innsending: ${innst.påminnelse === false ? "av" : "på"} – trykk for å bytte`);
    a.addAction("Hjelp: snarveier (stemple automatisk)");
    a.addAction("Synk med GitHub …");
    a.addAction("Har ikke jobbet denne perioden – skjul varsel");
    a.addAction("Avbryt");
    a.addCancelAction("Ferdig");
    const v = await visSheet(a);
    if (v < 0 || v >= 12) return !!innst.ansatt;
    if (v === 0) await redigerPersonalia(innst);
    else if (v === 1) {
      if (klynger) await velgHjem(innst, klynger);
      else await melding("Hjem velges fra tidslinjen", "Åpne «Tidslinje: importer og se oversikt» fra forsiden, så kan du velge hjem der.");
    }
    else if (v === 2) await stedsnavnMeny(innst);
    else if (v === 3) await filInnstillinger(innst);
    else if (v === 4) await sikkerhetskopiMeny(innst);
    else if (v === 5) await feilsøking(innst);
    else if (v === 6) {
      innst.enkelVisning = !innst.enkelVisning;
      GRAFISK_DIALOG = !innst.enkelVisning;
      lagreInnst(innst);
    } else if (v === 7) {
      innst.kartIPdf = innst.kartIPdf === false;
      lagreInnst(innst);
    } else if (v === 8) {
      innst.påminnelse = innst.påminnelse === false;
      lagreInnst(innst);
      await planleggPåminnelse(innst);
    } else if (v === 9) {
      await snarveiHjelp();
      await stemplerHjelp(innst);
    }
    else if (v === 10) await synkInnstillinger(innst);
    else if (v === 11) {
      await hoppOverPåminnelse(innst);
      await melding("Varselet er skjult", "Du får ikke varsel om innsending ut denne måneden. Det kommer tilbake automatisk neste måned.");
    }
  }
}

async function snarveiHjelp() {
  await melding(
    "Stemple automatisk med Snarveier",
    "1. Åpne Snarveier → Automatisering → ny personlig automatisering → «Ankomst» (velg jobben) → «Kjør umiddelbart».\n2. Legg til handlingen «Åpne URL» med adressen:\nscriptable:///run/Timeregistrering?handling=start\n\nDa spør scriptet «Stemple inn?» og du velger: nå, om 15 min (kaffe først), 15/30 min eller 1 time siden (jobben startet før du kom), eller annet klokkeslett.\n\nVil du slippe spørsmålet:\n…?handling=start&om=15 (start om 15 min)\n…?handling=start&siden=30 (startet for 30 min siden)\n…?handling=start&spør=nei (nå)\n\nUtstempling: lag en tilsvarende automatisering for «Forlater» med handling=slutt. Legg til &prosjekt=Kulturhuset&under=Sy for å starte et prosjekt samtidig.\n\nNavnet «Timeregistrering» må være likt som scriptets navn i Scriptable."
  );
}

// Navn på stedene (eget navn, ellers adresse), uten gjentakelser
async function stederNavn(steder, innst) {
  const navn = [];
  for (const s of steder) navn.push(await navnFor(s.loc, innst));
  return navn.filter((n, i) => n && navn.indexOf(n) === i).join(" → ");
}
async function byggStedTekster(rå, innst) {
  const ny = {};
  for (const d of rå) {
    if (d.før) ny[d.nøkkel + "|før"] = await stederNavn(d.før.steder, innst);
    for (let i = 0; i < d.hull.length; i++) ny[d.nøkkel + "|hull|" + i] = await stederNavn(d.hull[i].steder, innst);
  }
  STEDTEKST = ny;
}

// Stiller spørsmål om avbrudd og reise via annet sted. «For alle slike» sparer deg for gjentakelser.
async function stillSpørsmål(rå, svar, innst, jobbNavn) {
  const regel = {};
  const stederTekst = steder => stederNavn(steder, innst);
  for (const d of rå) {
    const dag = `${UKEDAG[d.dato.getDay()]} ${dm(d.dato)}`;
    const spm = [];
    if (d.før) spm.push({ nøkkel: `${d.nøkkel}|før`, type: "før", d });
    d.hull.forEach((h, i) => spm.push({ nøkkel: `${d.nøkkel}|hull|${i}`, type: "hull", h }));
    for (const q of spm) {
      if (svar[q.nøkkel] !== undefined) continue;
      if (regel[q.type] !== undefined) {
        svar[q.nøkkel] = regel[q.type];
        continue;
      }
      let a, v;
      for (;;) {
      let tekst;
      if (q.type === "før") {
        const st = q.d.før.steder;
        tekst = `Du dro hjemmefra ${hm(q.d.før.hjemUt)}, var ved ${await stederTekst(st)} (${hm(st[0].start)}–${hm(st[st.length - 1].end)}) og kom til ${jobbNavn} ${hm(q.d.blokker[0].s)}.\n\nSkal tiden fra ${hm(q.d.før.hjemUt)} (inkl. reisetid) regnes som arbeidstid?`;
      } else {
        const h = q.h;
        const st = h.steder.length ? ` Du var ved ${await stederTekst(h.steder)}.` : "";
        tekst = `Du forlot ${jobbNavn} ${hm(h.fra)} og var tilbake ${hm(h.til)} (${tidMs(h.til - h.fra)}).${st}\n\nSkal tiden utenfor regnes som arbeidstid?`;
      }
      a = new GAlert();
      a.title = dag;
      a.message = tekst;
      a.addAction("Ja, regn med");
      a.addAction("Nei");
      a.addAction("Ja, for alle slike");
      a.addAction("Nei, for alle slike");
      const stederHer = q.type === "før" ? q.d.før.steder : q.h.steder;
      if (stederHer.length) a.addAction("Gi stedet navn …");
      v = await a.present();
      if (v === 4) {
        await velgOgGiNavn(stederHer, innst);
        continue;
      }
      break;
      }
      if (v === 2) regel[q.type] = true;
      if (v === 3) regel[q.type] = false;
      svar[q.nøkkel] = v === 0 || v === 2;
    }
  }
}

async function velgKlokke(start) {
  try {
    const dp = new DatePicker();
    dp.initialDate = start;
    return await dp.pickTime();
  } catch (e) {
    return null;
  }
}

async function velgLunsj(nå) {
  const valg = [0, 15, 30, 45, 60, 90];
  const a = new GAlert();
  a.title = "Hvor lenge var lunsjen?";
  valg.forEach(m => a.addAction(m === 0 ? "Ingen lunsj" : `${m} min`));
  a.addAction("Annet …");
  const i = await sheetMedAvbryt(a, valg.length + 1, "Lukk");
  if (i < 0) return null;
  if (i < valg.length) return valg[i];
  const b = new GAlert();
  b.title = "Lunsj i minutter";
  b.addTextField("minutter", String(nå));
  b.addAction("OK");
  b.addCancelAction("Avbryt");
  if ((await b.present()) < 0) return null;
  const n = parseInt(b.textFieldValue(0), 10);
  return isNaN(n) ? null : Math.max(0, n);
}

async function redigerDag(d, manuell, kb) {
  const m = (manuell[d.nøkkel] = manuell[d.nøkkel] || {});
  const første = d.rader[0];
  const siste = d.rader[d.rader.length - 1];
  const a = new GAlert();
  a.title = `${UKEDAG[d.dato.getDay()]} ${dmy(d.dato)}`;
  a.message = `Faktisk: ${hm(første.innEksakt)}–${hmUt(siste.utEksakt, d.dato)}\nRegistrert: ${hm(første.inn)}–${hmUt(siste.ut, d.dato)}, lunsj ${d.lunsjMin} min\nTimer: ${tidMs(d.timerMs)}${d.notat ? "\n" + d.notat : ""}`;
  const valg = [];
  const leggTil = (tekst, fn) => {
    a.addAction(tekst);
    valg.push(fn);
  };
  leggTil("Vis rute på kart", async () => {
    await kb.kart();
    return "igjen";
  });
  leggTil("Tider, prosjekt, notat og bilder …", async () => {
    await kb.dag();
    return "igjen";
  });
  if (kb.steder)
    leggTil("Gi steder navn …", async () => {
      await kb.steder();
      return "igjen";
    });
  leggTil(d.hopp ? "Ta med dagen igjen" : "Ta ikke med dagen", async () => {
    m.hopp = !m.hopp;
  });
  leggTil("Nullstill endringer", async () => {
    delete manuell[d.nøkkel];
  });
  leggTil("Slett dag …", async () => {
    const ok = await kb.slett();
    return ok ? null : "igjen";
  });
  a.addAction("Avbryt");
  a.addCancelAction("Tilbake");
  const v = await visSheet(a);
  if (v >= 0 && valg[v]) {
    const r = await valg[v]();
    return r === "igjen" ? "igjen" : null; // «igjen» = åpne dagsvalgene på nytt
  }
}

// Fast mappe: Scriptable-bokmerke hvis det finnes, ellers mappen «Tidslinje» i Scriptable (synlig i Filer)
let MAPPE_OVERRIDE = null; // mappe valgt for denne kjøringen
// Finner bokmerket uavhengig av store/små bokstaver og mellomrom først/sist i navnet
function bokmerkeNavn(innst) {
  if (!innst.bokmerke) return null;
  try {
    if (fm.bookmarkExists(innst.bokmerke)) return innst.bokmerke;
    if (typeof fm.allFileBookmarks === "function") {
      const m = fm.allFileBookmarks().find(b => String(b.name).trim().toLowerCase() === String(innst.bokmerke).trim().toLowerCase());
      if (m) return m.name;
    }
  } catch (e) {}
  return null;
}
function fastMappe(innst) {
  if (MAPPE_OVERRIDE) return MAPPE_OVERRIDE;
  try {
    if (bokmerkeNavn(innst)) return fm.bookmarkedPath(bokmerkeNavn(innst));
  } catch (e) {}
  return fm.joinPath(fm.documentsDirectory(), "Tidslinje");
}
function mappeNavn(innst) {
  if (MAPPE_OVERRIDE) return "mappen du valgte nå";
  try {
    if (bokmerkeNavn(innst)) return `bokmerket «${bokmerkeNavn(innst).trim()}»`;
  } catch (e) {}
  const mangler = innst.bokmerke ? `bokmerket «${innst.bokmerke}» finnes ikke i Scriptable, så jeg bruker ` : "";
  return `${mangler}Scriptable-mappen «Tidslinje» (Filer → På min iPhone → Scriptable)`;
}
const på = x => (x !== false ? "på" : "av");

async function filInnstillinger(innst) {
  for (;;) {
    const a = new GAlert();
    a.title = "Filer og mapper";
    a.message = `Fast mappe: ${mappeNavn(innst)}\nDatafil: ${innst.datafil}\nRapporter lagres i «Rapporter». Notater, bilder og logg ligger i «Data». Endring av mappe gjelder neste gang du åpner scriptet.`;
    a.addAction("Endre bokmerke og filnavn");
    a.addAction(`Åpne datafil automatisk: ${på(innst.autoÅpne)}`);
    a.addAction(`Lagre rapporter i fast mappe: ${på(innst.lagreFast)}`);
    a.addAction(`Forhåndsvis før lagring: ${på(innst.forhåndsvis)}`);
    a.addAction("Hjelp: lag bokmerke");
    const v = await sheetMedAvbryt(a, 5, "Ferdig");
    if (v < 0) return;
    if (v === 0) {
      const t = new GAlert();
      t.title = "Bokmerke og filnavn";
      t.message = "Bokmerkenavnet må være likt som i Scriptable (Innstillinger → File Bookmarks). La det stå tomt for å bruke Scriptable-mappen.";
      t.addTextField("Bokmerke", innst.bokmerke || "");
      t.addTextField("Datafilnavn", innst.datafil || "Tidslinje.json");
      t.addAction("Lagre");
      t.addCancelAction("Avbryt");
      if ((await t.present()) === 0) {
        innst.bokmerke = t.textFieldValue(0).trim();
        innst.datafil = t.textFieldValue(1).trim() || "Tidslinje.json";
      }
    } else if (v === 1) innst.autoÅpne = innst.autoÅpne === false;
    else if (v === 2) innst.lagreFast = innst.lagreFast === false;
    else if (v === 3) innst.forhåndsvis = innst.forhåndsvis === false;
    else if (v === 4)
      await melding(
        "Slik lager du bokmerke",
        "1. Åpne Scriptable og trykk på tannhjulet.\n2. Velg File Bookmarks, så legg til bokmerke og velg mappen du vil bruke (f.eks. i iCloud Drive).\n3. Velg mappen iCloud Drive → «Tromsø Møbelstopp» og gi bokmerket navnet «Tromsø Møbelstopp» (eller skriv inn navnet du valgte her).\n\nLegg datafila i mappen med fast navn. Rapportene havner i «Rapporter», og notater, bilder og logg i «Data». Uten bokmerke brukes Scriptable-mappen «Tidslinje»."
      );
    lagreInnst(innst);
  }
}

// Hvis bokmerket mangler: la brukeren velge mappe for denne kjøringen
async function avklarMappe(innst) {
  let bok = false;
  try {
    bok = !!bokmerkeNavn(innst);
  } catch (e) {}
  if (bok || innst.autoÅpne === false) return true;
  if (fm.fileExists(fm.joinPath(fastMappe(innst), innst.datafil || "Tidslinje.json"))) return true;
  let alle = "";
  try {
    if (typeof fm.allFileBookmarks === "function") alle = "\n\nBokmerker i Scriptable: " + (fm.allFileBookmarks().map(b => b.name).join(", ") || "ingen");
  } catch (e) {}
  const a = new GAlert();
  a.title = "Fant ikke bokmerket";
  a.message = `Jeg leter etter bokmerket «${innst.bokmerke}» i Scriptable (navnet må være helt likt).${alle}\n\nDu kan velge mappen nå, så brukes den denne gangen (velg iCloud Drive → Tromsø Møbelstopp).`;
  a.addAction("Velg mappe nå");
  a.addAction("Bruk lokal mappe");
  a.addCancelAction("Avbryt");
  const v = await a.present();
  if (v < 0) return false;
  if (v === 0) {
    try {
      const m = await DocumentPicker.openFolder();
      const sti = Array.isArray(m) ? m[0] : m;
      if (sti) MAPPE_OVERRIDE = sti;
    } catch (e) {
      await melding("Kunne ikke åpne mappe", String(e && e.message ? e.message : e));
    }
  }
  return true;
}

// Finner filen, også hvis den ligger i iCloud og ikke er lastet ned
async function filFinnes(sti) {
  if (fm.fileExists(sti)) return true;
  try {
    const deler = sti.split("/");
    const navn = deler.pop();
    if (fm.fileExists(deler.join("/") + "/." + navn + ".icloud")) {
      await fm.downloadFileFromiCloud(sti);
      return fm.fileExists(sti);
    }
  } catch (e) {}
  return false;
}

// Velger datafil: fast fil hvis den finnes, ellers filvelger
async function velgDatafil(innst) {
  const sti = fm.joinPath(fastMappe(innst), innst.datafil || "Tidslinje.json");
  if (innst.autoÅpne !== false) {
    if (await filFinnes(sti)) return sti;
    let innhold = "";
    try {
      innhold = fm.listContents(fastMappe(innst)).slice(0, 8).join(", ");
    } catch (e) {}
    const a = new GAlert();
    a.title = "Fant ikke datafila";
    a.message = `Leter etter «${innst.datafil}»: ${mappeNavn(innst)}.\n\nLag bokmerket i Scriptable (tannhjul → File Bookmarks), eller velg en fil nå. Navnet må skrives helt likt.\n\nI mappen ligger: ${innhold || "(ingenting funnet)"}`;
    a.addAction("Velg fil");
    a.addAction("Slå av automatisk åpning");
    a.addCancelAction("Avbryt");
    const v = await a.present();
    if (v < 0) return null;
    if (v === 1) {
      innst.autoÅpne = false;
      lagreInnst(innst);
    }
  }
  const [valgt] = await DocumentPicker.open(["public.json"]);
  return valgt || null;
}

// Forhåndsviser (valgfritt) og lagrer rapporten. Returnerer true hvis den ble lagret.
async function lagreFil(b64, filnavn, innst, stille) {
  const navn = (TESTMODUS ? "TEST " : "") + filnavn.replace(/[\\/:*?"<>|]/g, "_");
  const tmp = fm.joinPath(fm.temporaryDirectory(), navn);
  const data = Data.fromBase64String(b64);
  fm.write(tmp, data);
  if (stille) {
    const dm1 = /(\d{4})-(\d{2})-\d{2}/.exec(navn);
    const iD = dagNøkkel(new Date());
    const mp = fm.joinPath(fm.joinPath(fm.joinPath(fastMappe(innst), TESTMODUS ? "Rapporter_TEST" : "Rapporter"), dm1 ? dm1[1] : iD.slice(0, 4)), dm1 ? dm1[2] : iD.slice(5, 7));
    if (!fm.fileExists(mp)) fm.createDirectory(mp, true);
    fm.write(fm.joinPath(mp, navn), data);
    return mp;
  }
  const vis = innst.forhåndsvis !== false;
  const fast = innst.lagreFast !== false;
  if (vis) {
    try {
      await QuickLook.present(tmp, false);
    } catch (e) {}
  }
  const tilFiler = async () => {
    if (typeof DocumentPicker.exportData === "function") await DocumentPicker.exportData(data, navn);
    else await QuickLook.present(tmp, true);
    return true;
  };
  const tilFast = async () => {
    const dm0 = /(\d{4})-(\d{2})-\d{2}/.exec(navn);
    const iDag = dagNøkkel(new Date());
    const år = dm0 ? dm0[1] : iDag.slice(0, 4);
    const mnd = dm0 ? dm0[2] : iDag.slice(5, 7);
    const mappe = fm.joinPath(fm.joinPath(fm.joinPath(fastMappe(innst), TESTMODUS ? "Rapporter_TEST" : "Rapporter"), år), mnd);
    if (!fm.fileExists(mappe)) fm.createDirectory(mappe, true);
    fm.write(fm.joinPath(mappe, navn), data);
    const iCloud = /Mobile Documents|CloudDocs|iCloud/i.test(mappe);
    const b = new GAlert();
    b.title = "Lagret";
    b.message = `${navn}\n\nLagret i:\n${mappe}${iCloud ? "" : "\n\nOBS: Dette er en lokal mappe på telefonen, ikke iCloud Drive. Bruk «Lagre i Filer …» for å velge iCloud Drive → Tromsø Møbelstopp, eller opprett bokmerket «" + (innst.bokmerke || "Tromsø Møbelstopp") + "» i Scriptable (Innstillinger → File Bookmarks)."}`;
    b.addAction("OK");
    b.addAction("Åpne mappen i Filer");
    b.addAction("Lagre en kopi i Filer …");
    const v = await sheetMedAvbryt(b, 3, "Lukk");
    if (v === 1) {
      try {
        Safari.open("shareddocuments://" + encodeURI(mappe));
      } catch (e) {}
    } else if (v === 2) await tilFiler();
    return true;
  };
  if (!vis) return fast ? await tilFast() : await tilFiler();
  const a = new GAlert();
  a.title = "Lagre rapporten?";
  a.message = navn;
  const valg = [];
  if (fast) {
    a.addAction("Lagre i fast mappe");
    valg.push(tilFast);
  }
  a.addAction("Lagre i Filer …");
  valg.push(tilFiler);
  const v = await sheetMedAvbryt(a, valg.length, "Ikke lagre");
  return v >= 0 ? await valg[v]() : false;
}

const pause = ms => new Promise(r => (typeof Timer !== "undefined" ? Timer.schedule(ms, false, r) : setTimeout(r, ms)));

// Oppstartssjekk: advarsel om reservemappe, og tilbud om å flytte lokal data til fast mappe
async function sjekkDatamappe(innst) {
  if (TESTMODUS) return;
  try {
    const lokal = fm.joinPath(fm.joinPath(fm.documentsDirectory(), "Tidslinje"), "Data");
    const aktiv = DATAMAPPE || lokal;
    let bok = !!MAPPE_OVERRIDE;
    try { bok = bok || !!bokmerkeNavn(innst); } catch (e) {}
    if (!bok && innst.bokmerke) {
      const a = new GAlert();
      a.title = "Bruker reservemappen";
      a.message = `Fant ikke bokmerket «${innst.bokmerke.trim()}». Data (logg, registrering, notater) lagres nå lokalt i Scriptable-mappen og ikke i iCloud-mappen din.\n\nOppretter du bokmerket med nøyaktig samme navn som mappen, lagres alt på riktig sted.`;
      a.addAction("OK");
      await a.present();
      return;
    }
    if (bok && lokal !== aktiv && fm.fileExists(lokal)) {
      const filer = fm.listContents(lokal).filter(f => /\.(json|jpg|txt)$/.test(f) && f !== "debug.txt" && !fm.fileExists(fm.joinPath(aktiv, f)));
      if (filer.length) {
        const a = new GAlert();
        a.title = "Data i reservemappen";
        a.message = `Fant ${filer.length} fil(er) i den lokale mappen som ikke finnes i fast mappe (f.eks. ${filer.slice(0, 3).join(", ")}). Vil du kopiere dem over?`;
        a.addAction("Kopier over");
        a.addAction("Ikke nå");
        if ((await a.present()) === 0) {
          for (const f of filer) fm.copy(fm.joinPath(lokal, f), fm.joinPath(aktiv, f));
          await melding("Kopiert", `${filer.length} fil(er) kopiert til fast mappe.`);
        }
      }
    }
  } catch (e) {}
}

async function main() {
  SNARVEI = !config.runsInApp || !!(args && args.queryParameters && args.queryParameters.handling) || !!(args && args.shortcutParameter);
  // Snarveier og URL-kall går alltid mot de ekte dataene
  const argv0 = lesArgumenter();
  TESTMODUS = !argv0.handling && Keychain.contains(TESTFLAGG) && Keychain.get(TESTFLAGG) === "1";
  const T0 = Date.now();
  const innst = lastInnst();
  GRAFISK_DIALOG = !innst.enkelVisning;
  if (!(await avklarMappe(innst))) return;
  await settDatamappe(innst);
  dbg("=== ny kjøring ===");
  autoBackup();
  planleggPåminnelse(innst).catch(() => {});

  // --- Snarvei/URL: scriptable:///run/Timeregistrering?handling=start (eller slutt, bytt, idag) ---
  await behandleStempler(innst);
  const argv = lesArgumenter();
  if (argv.handling && (await kjørHandling(innst, argv))) {
    await synkHvisSkitten(innst);
    return;
  }
  await sjekkDatamappe(innst);
  // Synk går i bakgrunnen mens menyen vises (den tok flere sekunder før menyen kom opp)
  dbg(`oppstart til meny: ${Date.now() - T0} ms`);
  synkNå(innst).catch(() => {});
  await hovedløkke(innst);
  await ventSynk();
  await synkHvisSkitten(innst);
  await planleggPåminnelse(innst);
}

async function byttTestmodus(innst) {
  const på = !TESTMODUS;
  const a = new GAlert();
  a.title = på ? "Slå på testmodus?" : "Slå av testmodus?";
  a.message = på
    ? "Du får egne data i «Data_TEST» og egne innstillinger, fylt med en kopi av dine data første gang. De ekte dataene røres ikke. Snarveier bruker fortsatt de ekte dataene."
    : "Du går tilbake til dine ekte data. Testdataene beholdes til neste gang du slår på testmodus.";
  a.addAction(på ? "Slå på" : "Slå av");
  a.addCancelAction("Avbryt");
  if ((await a.present()) !== 0) return;
  Keychain.set(TESTFLAGG, på ? "1" : "0");
  TESTMODUS = på;
  const ny = lastInnst();
  Object.keys(innst).forEach(k => delete innst[k]);
  Object.assign(innst, ny);
  await settDatamappe(innst);
}
async function nullstillTest(innst) {
  if (!TESTMODUS) return;
  const a = new GAlert();
  a.title = "Nullstille testdata?";
  a.message = "Testmappen og testinnstillingene slettes og fylles på nytt med en ny kopi av dine ekte data. De ekte dataene røres ikke.";
  a.addDestructiveAction("Nullstill");
  a.addCancelAction("Avbryt");
  if ((await a.present()) !== 0) return;
  try {
    fm.remove(fm.joinPath(fastMappe(innst), "Data_TEST"));
  } catch (e) {}
  try {
    if (typeof Keychain.remove === "function") Keychain.remove("timereg_v1_test");
  } catch (e) {}
  const ny = lastInnst();
  Object.keys(innst).forEach(k => delete innst[k]);
  Object.assign(innst, ny);
  await settDatamappe(innst);
  await melding("Testdata nullstilt", "Testmappen er fylt på nytt med en kopi av dine ekte data.");
}

// Startvalg: uten tidslinje (forsiden) eller med tidslinje (importer, periode, oversikt)
async function hovedløkke(innst) {
  for (;;) {
    const a = new GAlert();
    a.title = "Timeregistrering";
    a.message = (TESTMODUS ? "🧪 TESTMODUS – ekte data er ikke berørt\n\n" : "") + "Hvordan vil du starte?" + (påminnelseTekst(innst) ? "\n\n" + påminnelseTekst(innst) : "") + (synkAktiv(innst) && ventendeForslag().length ? `\n\n📝 ${ventendeForslag().length} forslag fra sjef venter på godkjenning.` : "");
    // Alt unntatt denne oppstartsmenyen vises grafisk: valget kjøres i en åpen side, og forsiden vises når det er ferdig
    const vert = fn => (innst.enkelVisning ? fn() : medVert(innst, fn));
    const valg = [
      ["Forsiden", async () => (await forsideVis(innst), true)],
      ["Prosjektmodus", async () => (await prosjektModus(innst), true)],
      [
        "Tidslinje og rapporter …",
        async () => {
          const antLås = alleLåsOppføringer().length;
          const u = [
            ["Rapporter uten tidslinje", async () => (await vert(() => tidslinjeØkt(innst, null, true)), true)],
            ["Velg tidslinje (importer og periode)", async () => (await vert(() => tidslinjeØkt(innst)), true)],
          ];
          if (antLås) u.push([`Innsendte perioder (${antLås})`, async () => (await vert(() => låstePerioderMeny(innst)), !innst.enkelVisning)]);
          const b = new GAlert();
          b.title = "Tidslinje og rapporter";
          u.forEach(x => b.addAction(x[0]));
          const w = await sheetMedAvbryt(b, u.length, "Tilbake");
          if (w < 0) return false;
          return await u[w][1]();
        },
      ],
    ];
    if (synkAktiv(innst) && ventendeForslag().length) valg.push([`Forslag fra sjef (${ventendeForslag().length})`, async () => (await vert(() => forslagMeny(innst)), !innst.enkelVisning)]);
    if (påminnelseTekst(innst)) valg.push(["Har ikke jobbet denne perioden – skjul varsel", async () => (await hoppOverPåminnelse(innst), false)]);
    valg.push(["Innstillinger", async () => (await vert(() => redigerInnstillinger(innst, null)), !innst.enkelVisning)]);
    valg.push([`Testmodus: ${TESTMODUS ? "PÅ – slå av" : "av – slå på"}`, async () => (await byttTestmodus(innst), false)]);
    if (TESTMODUS) valg.push(["Nullstill testdata …", async () => (await nullstillTest(innst), false)]);
    valg.forEach(x => a.addAction(x[0]));
    const v = await sheetMedAvbryt(a, valg.length, "Avslutt");
    if (v < 0) return;
    if (await valg[v][1]()) return;
  }
}

// Forsiden uten tidslinje: grafisk side (eller enkle menyer hvis valgt i innstillinger)
const VENTE_HTML = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><style>:root{color-scheme:light dark}body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;font:17px -apple-system,system-ui,sans-serif;background:Canvas;color:GrayText}</style></head><body>Et øyeblikk …</body></html>`;
// Kjører et valg i en åpen side slik at dialogene blir grafiske. Når valget er ferdig vises forsiden i samme side.
async function medVert(innst, fn) {
  const wv = new WebView();
  await wv.loadHTML(VENTE_HTML);
  const vis = presenterVV(wv);
  await pause(250);
  try {
    await fn();
  } catch (e) {
    dbg("feil i valg: " + (e && e.message ? e.message : e));
    try {
      await melding("Noe gikk galt", String(e && e.message ? e.message : e));
    } catch (e2) {}
  }
  try {
    await forsideVis(innst, wv);
  } catch (e) {
    dbg("forside feilet: " + (e && e.message ? e.message : e));
  }
  await vis;
}
async function forsideVis(innst, wvIn) {
  const sted0 = await finnSted(innst, null);
  if (!sted0) return;
  if (innst.enkelVisning) {
    if ((await forside(innst, sted0)) === "tidslinje") await tidslinjeØkt(innst);
    return;
  }
  const st = () => innst.sisteJobb || sted0;
  const dag0 = () => dagNøkkel(new Date());
  const kjør = async (type, nøk, wv) => {
    const sted = st();
    if (type === "oppdater") {
      await oppdaterSynk(innst);
      return;
    }
    if (type === "oppg") {
      await oppgaveMeny(innst, nøk, sted);
      await synkHvisSkitten(innst);
      return;
    }
    if (type === "tilsjef") {
      await oppgaveTilSjef(innst);
      return;
    }
    if (type === "prosjektmodus") {
      await prosjektModus(innst, wv);
      return "ferdig";
    }
    if (type === "stempel") {
      const r = hentReg(sted, dag0());
      if (r.start && !r.slutt) await stempleUt(sted);
      else await stempleInn(sted);
    } else if (type === "bytt") await byttProsjekt(sted);
    else if (type === "notat") await dagsside(sted, nøk || dag0(), null, null);
    else if (type === "reg") await registreringMeny(sted, dag0());
    else if (type === "dag") await dagMeny(sted, nøk);
    else if (type === "prosjekter") await prosjekterMeny();
    else if (type === "sok") await søkSide(innst);
    else if (type === "ordre") await ordreSide(innst);
    else if (type === "rapporter") {
      if ((await rapportMeny(innst, sted)) === "tidslinje") await tidslinjeØkt(innst);
    } else if (type === "tidslinje") await tidslinjeØkt(innst);
    else if (type === "forslag") await forslagMeny(innst);
    else if (type === "innst") await redigerInnstillinger(innst, null);
    await synkHvisSkitten(innst);
  };
  await grafiskSide(
    y => byggForsideHtml(oppgaverTilGrupper(Object.assign(forsideData(st(), innst), { y, poll: true }))),
    kjør,
    () => JSON.stringify([lastMan(), lastNotater(), innst.sisteJobb, innst.enkelVisning, lastSynk().behandlet, lastSynk().notater.length, lastSynk().oppgaver, lastSynk().oppgStatus, lastSynk().sjefStatus]),
    wvIn
  );
}

// Generisk grafisk side (WebView). Trykk legges i kø og dialogene startes fra en timer, med Avbryt i alle dialoger.
async function grafiskSide(lag, kjør, tilstand, wvIn) {
  const wv = wvIn || new WebView();
  let sistTrykk = 0;
  const håndter = async (type, nøkkel, y) => {
    const før = tilstand();
    const res = await kjør(type, nøkkel, wv);
    if (res === "ferdig") return; // kjør har byttet innholdet i siden selv
    try {
      if (tilstand() === før) {
        dbg("uendret – siden lastes ikke på nytt");
        return;
      }
      await wv.loadHTML(lag(y));
      dbg("side lastet på nytt");
    } catch (e) {
      dbg("feil ved lasting: " + (e && e.message ? e.message : e));
    }
  };
  const kø = [];
  const tøm = () => {
    while (kø.length) {
      const t = kø.shift();
      dbg(`start ${t.type}`);
      håndter(t.type, t.n, t.y).then(
        () => dbg(`ferdig ${t.type}`),
        e => dbg(`feil ${t.type}: ${e && e.message ? e.message : e}`)
      );
    }
  };
  wv.shouldAllowRequest = req => {
    const u = String(req.url);
    if (u.indexOf("tidpaasted://") !== 0) return true;
    const mt = /^tidpaasted:\/\/(\w+)/.exec(u);
    const q = k => {
      const r = new RegExp("[?&]" + k + "=([^&]*)").exec(u);
      return r ? r[1] : "";
    };
    if (!mt) return false;
    const nå = Date.now();
    if (nå - sistTrykk < 600) {
      dbg(`ignorert (dobbelttrykk) ${mt[1]}`);
      return false;
    }
    sistTrykk = nå;
    let n = q("n");
    try {
      n = decodeURIComponent(n);
    } catch (e) {}
    let y = parseInt(q("y"), 10);
    if (isNaN(y) || y < 0) y = 0;
    dbg(`trykk ${mt[1]} n=${n}`);
    kø.push({ type: mt[1], n, y });
    if (typeof Timer !== "undefined") Timer.schedule(50, false, tøm);
    return false;
  };
  await wv.loadHTML(lag(0));
  if (!wvIn) await presenterVV(wv);
}

// Tidslinje: velg fil, periode og sted, så oversikten med dager og rapporter
// Dine stemplinger vinner alltid. Når importert tidslinje avviker, spør vi før noe endres.
const TL_AVVIK_MIN = 15;
async function godkjennTidslinje(rå, jobb) {
  const sett = [];
  rå.forEach(d => {
    if (d.manuellDag) return;
    const reg = hentReg(jobb.navn, d.nøkkel);
    const a = tilMin(reg.start);
    const b = tilMin(reg.slutt);
    if (a === null && b === null) return;
    const tlA = d.blokker[0].s;
    const tlB = d.blokker[d.blokker.length - 1].e;
    const sig = `${hm(tlA)}-${hmUt(tlB, d.dato)}`;
    if (reg.tl && reg.tl.t === sig) return;
    const minA = tlA.getHours() * 60 + tlA.getMinutes();
    const minB = Math.round((+tlB - +d.dato) / MIN);
    const avvik = (a !== null && Math.abs(a - minA) >= TL_AVVIK_MIN) || (b !== null && Math.abs(b - minB) >= TL_AVVIK_MIN);
    if (!avvik) return;
    sett.push({ d, reg, sig, tekst: `${UKEDAG[d.dato.getDay()]} ${dm(d.dato)}: dine ${reg.start || "–"}–${reg.slutt || "–"} · tidslinje ${hm(tlA)}–${hmUt(tlB, d.dato)}` });
  });
  if (!sett.length) return;
  const lagre = (x, v) => {
    const r = x.reg;
    if (v === "bruk") {
      settReg(jobb.navn, x.d.nøkkel, { start: "", slutt: "", lunsj: r.lunsj, linjer: r.linjer, tl: { t: x.sig, v, man: { start: r.start, slutt: r.slutt } } });
    } else settReg(jobb.navn, x.d.nøkkel, { start: r.start, slutt: r.slutt, lunsj: r.lunsj, linjer: r.linjer, tl: { t: x.sig, v } });
  };
  const a = new GAlert();
  a.title = `Tidslinjen avviker fra stemplingene dine (${sett.length})`;
  a.message = sett.slice(0, 8).map(x => "• " + x.tekst).join("\n") + (sett.length > 8 ? `\n… og ${sett.length - 8} til` : "") + "\n\nDine egne tider brukes inntil du bestemmer noe annet.";
  a.addAction("Behold mine stemplinger (anbefalt)");
  a.addAction("Gå gjennom én og én");
  a.addAction("Bruk tidslinjens tider på alle");
  a.addCancelAction("Bestem senere");
  const v = await a.present();
  if (v === 0) sett.forEach(x => lagre(x, "behold"));
  else if (v === 2) sett.forEach(x => lagre(x, "bruk"));
  else if (v === 1) {
    for (const x of sett) {
      const b = new GAlert();
      b.title = `${UKEDAG[x.d.dato.getDay()]} ${dm(x.d.dato)}`;
      b.message = `Du stemplet ${x.reg.start || "–"}–${x.reg.slutt || "–"}\nTidslinjen viser ${x.sig}`;
      b.addAction("Behold mine tider");
      b.addAction("Bruk tidslinjens tider");
      b.addCancelAction("Spør igjen senere");
      const w = await b.present();
      if (w === 0) lagre(x, "behold");
      else if (w === 1) lagre(x, "bruk");
      else if (w === -1) break;
    }
  }
}

async function tidslinjeØkt(innst0, lås = null, utenTl = false) {
  const uten = !!utenTl || !!(lås && lås.e.utenTidslinje);
  let innst = innst0;
  let jsonData;
  let sti = null;
  let per;
  let jobb;
  if (uten && !lås) {
    // Uten tidslinje: bare det som er registrert og stemplet manuelt
    jsonData = { semanticSegments: [] };
  } else if (lås) {
    // Låst periode: bruker øyeblikksbildet (tidslinjeutsnitt og innstillinger som ble brukt)
    innst = Object.assign({}, innst0, lås.snap.innst);
    jsonData = lås.e.tidslinje;
    per = { fra: datoFraNøkkel(lås.e.fra), til: nesteDag(datoFraNøkkel(lås.e.til)), sett: true };
    jobb = lås.e.jobb;
  } else {
    sti = await velgDatafil(innst);
    if (!sti) return;
    if (fm.isFileStoredIniCloud(sti) && !fm.isFileDownloaded(sti)) await fm.downloadFileFromiCloud(sti);
    jsonData = JSON.parse(fm.readString(sti));
  }
  const alleBesøk = lesBesøk(jsonData);
  const rute = lesRute(jsonData);
  if (!alleBesøk.length && !uten) {
    await melding("Ingen besøk funnet", "Filen inneholdt ingen steder jeg kjenner igjen.");
    return;
  }
  const klynger = lagKlynger(alleBesøk, RADIUS_JOBB);

  // --- Periode og sted ---
  if (!lås) {
    per = await velgPeriode();
    if (!per) return;
    if (uten) {
      const navn = await finnSted(innst, null);
      if (!navn) return;
      jobb = innst.steder.find(s => s.navn === navn) || { navn };
    } else jobb = await velgJobb(innst, klynger);
    if (!jobb) return;
    innst.sisteJobb = jobb.navn;
    lagreInnst(innst);
    const nk = perFraTil(per);
    const lk = hentLås(jobb.navn, nk.fra, nk.til);
    if (lk) {
      const v = await låstDialog(lk);
      if (v === "avbryt") return;
      if (v === "åpne") {
        await åpneLåst(innst0, lk);
        return;
      }
      låsOpp(lk);
    }
    if (!per.sett && !(await sjekkLogg(jobb.navn, per))) return;
    if (!innst.hjem && !uten) {
      const h = await velgHjem(innst, klynger);
      if (!h) await melding("Uten hjem", "Da hopper jeg over spørsmålene om reise via andre steder.");
    }
  }
  const nf = perFraTil(per);
  // Låst = åpnet fra øyeblikksbilde, eller låst i lagringen (f.eks. rett etter innsending)
  const erLåst = () => !!lås || !!hentLås(jobb.navn, nf.fra, nf.til);

  // --- Analyse og spørsmål ---
  const rå = analyserDager(alleBesøk, jobb, innst.hjem, per.fra, per.til);
  // Dager som bare finnes som manuell registrering (start og slutt satt)
  const lagManuellDag = nøk => {
    const reg = hentReg(jobb.navn, nøk);
    const a = tilMin(reg.start);
    const b = tilMin(reg.slutt);
    const dato = datoFraNøkkel(nøk);
    const komplett = a !== null && b !== null && b > a;
    const i = rå.findIndex(x => x.nøkkel === nøk);
    if (i >= 0 && !rå[i].manuellDag) return; // finnes i tidslinjen – manuelle tider legges oppå
    if (i >= 0) rå.splice(i, 1);
    if (!komplett) return;
    rå.push({
      nøkkel: nøk,
      dato,
      manuellDag: true,
      blokker: [{ s: new Date(+dato + a * MIN), e: new Date(+dato + b * MIN) }],
      hull: [],
      før: null,
    });
    rå.sort((x, y) => (x.nøkkel < y.nøkkel ? -1 : 1));
  };
  Object.keys(lastMan().dager).forEach(k => {
    const [st, nøk] = k.split("|");
    if (st === jobb.navn && nøk >= dagNøkkel(per.fra) && nøk <= dagNøkkel(new Date(per.til.getTime() - 1))) lagManuellDag(nøk);
  });
  if (!rå.length)
    await melding("Ingen dager funnet", `Fant ingen besøk ved «${jobb.navn}» i perioden ${dmy(per.fra)}–${dmy(new Date(per.til.getTime() - 1))}. Du kan legge til dager manuelt fra menyen.`);
  const svar = {};
  const manuell = {};
  const gammel = hentPeriode(jobb.navn, per);
  if (gammel) {
    Object.assign(svar, gammel.svar);
    Object.assign(manuell, gammel.manuell);
    dbg(`periode gjenopprettet (lagret ${gammel.lagret}): ${Object.keys(manuell).length} dager med endringer, ${Object.keys(svar).length} svar`);
  }
  stedKandidater = [];
  rå.forEach(d => {
    if (d.før) d.før.steder.forEach(s => stedKandidater.push({ loc: s.loc }));
    d.hull.forEach(h => h.steder.forEach(s => stedKandidater.push({ loc: s.loc })));
  });
  if (!lås && !uten) await godkjennTidslinje(rå, jobb);
  if (!lås) await stillSpørsmål(rå, svar, innst, jobb.navn);
  await byggStedTekster(rå, innst);
  await oppdaterStedsindeks(rå, innst, jobb.navn);
  perSistLagret = "";
  lagrePeriode(jobb.navn, per, manuell, svar, true);

  // --- Gjennomgang og eksport ---
  const ctx = (medVedlegg = false) => ({
    sted: jobb.navn,
    ansatt: innst.ansatt || "Ansatt",
    stilling: innst.stilling,
    sats: innst.sats || 0,
    timerMnd: innst.timerMnd,
    overtidFaktor: innst.overtidFaktor,
    lunsjMin: innst.lunsjMin,
    fra: per.fra,
    til: per.til,
    vedlegg: medVedlegg ? rapportVedlegg(false) : [],
    prosjektSum: prosjektSum(null),
    prosjektLinjer: prosjektLinjer(),
    endringsLogg: (lastLåste()[låsNøk(jobb.navn, nf.fra, nf.til)] || {}).endringsLogg || [],
  });
  const filnavn = (ending, tillegg = "") =>
    `Timeliste ${jobb.navn} ${dagNøkkel(per.fra)} – ${dagNøkkel(new Date(per.til.getTime() - 1))}${tillegg}.${ending}`;
  // Timer per prosjekt (alle aktive dager), evt. bare for ett prosjekt
  const prosjektSum = filter => {
    const m = {};
    dager
      .filter(d => !d.hopp)
      .forEach(d =>
        hentReg(jobb.navn, d.nøkkel).linjer.forEach(l => {
          if (!filter || filter.includes(l.p)) m[l.p] = (m[l.p] || 0) + l.min;
        })
      );
    return Object.keys(m)
      .sort()
      .map(n => ({ navn: n, min: m[n] }));
  };
  const prosjektLinjer = () => {
    const ut = [];
    dager
      .filter(d => !d.hopp)
      .sort((a, b) => a.dato - b.dato)
      .forEach(d => hentReg(jobb.navn, d.nøkkel).linjer.forEach(l => ut.push({ dato: d.dato, p: l.p, u: l.u || "", b: l.b, min: l.min })));
    return ut;
  };
  // Logg per dag: tider, prosjektlinjer, notat og bilder. ag = uten private automatiske notater og faktiske tider.
  const rapportVedlegg = (ag, filter) =>
    dager
      .filter(d => !d.hopp)
      .sort((a, b) => a.dato - b.dato)
      .map(d => {
        const n = hentNotat(jobb.navn, d.nøkkel);
        const reg = hentReg(jobb.navn, d.nøkkel);
        const linjer = filter ? reg.linjer.filter(l => filter.includes(l.p)) : reg.linjer;
        if (filter && !linjer.length) return null;
        const tider = d.rader.map(r => `${hm(r.inn)}–${hmUt(r.ut, d.dato)}`).join(" og ");
        const faktisk = ag ? "" : ` · faktisk ${d.rader.map(r => `${hm(r.innEksakt)}–${hmUt(r.utEksakt, d.dato)}`).join(" og ")}`;
        return {
          dato: d.dato,
          info: `${tider} · lunsj ${d.lunsjMin} min · ${tidMs(d.timerMs)}${faktisk}`,
          linjer: linjer.map(linjeTekst),
          tekst: [ag ? "" : d.notat, ag ? "" : n.tekst, n.felles, ...n.pnotater.filter(t => !filter || filter.includes(t.p)).map(t => `${t.p}: ${t.t}`)].filter(Boolean).join("\n"),
          bilder: n.bilder
            .filter(b => !b.pf && (ag ? bildeDelt(b) : true) && (!filter || filter.includes(b.p) || (b.f && !b.p)))
            .map(b => {
              try {
                return { b: fm.read(bildeUtSti(b, n.bilder)).toBase64String(), k: [b.p ? b.p + (b.u ? " › " + b.u : "") : "", b.k].filter(Boolean).join(": ") };
              } catch (e) {
                return null;
              }
            })
            .filter(Boolean),
        };
      })
      .filter(Boolean);
  const sikreOpplysninger = async (trengerSats = true) => {
    if (innst.ansatt && (innst.sats || !trengerSats)) return true;
    await melding("Mangler opplysninger", trengerSats ? "Fyll inn navn og timesats først." : "Fyll inn navn først.");
    return await redigerInnstillinger(innst, klynger);
  };

  const låsNå = async () => {
    beregn();
    if (erLåst()) return;
    låsPeriode(jobb, per, innst, jsonData, manuell, svar, S, dager, uten);
    await melding("🔒 Perioden er låst", "Timer og tider er lagret slik de ble sendt. Åpne den igjen under «Innsendte perioder» (eller velg samme periode). Trenger du å rette noe, kan du låse opp.");
  };
  const låsKnapp = async () => {
    if (erLåst()) {
      const e = lås ? lås.e : hentLås(jobb.navn, nf.fra, nf.til);
      if (e && (await bekreftLåsOpp(e))) {
        if (lås) await melding("Låst opp", "Åpne perioden på nytt via «Velg tidslinje» for å endre den. Denne visningen er fortsatt skrivebeskyttet.");
      }
    } else {
      const a = new GAlert();
      a.title = "Låse perioden?";
      a.message = "Timer og tider fryses slik de er nå. Du kan låse opp senere.";
      a.addAction("Lås");
      a.addCancelAction("Avbryt");
      if ((await a.present()) === 0) await låsNå();
    }
  };
  const låstMelding = () => melding("Perioden er låst", "Lås opp perioden for å endre. Du kan fortsatt se oversikt, rute og kart, og lage rapporter.");

  // Oversikten er en nettside i en WebView. Trykk sendes som tidpaasted://-lenker, og siden oppdateres på stedet.
  let dager = [];
  let S = null;
  const beregn = () => {
    dager = rå.map(d => byggDag(d, svar, Object.assign({}, regTilMan(hentReg(jobb.navn, d.nøkkel), d.dato), manuell[d.nøkkel] || {}), innst));
    dager.forEach(d => (d.egetNotat = notatTekstAlle(hentNotat(jobb.navn, d.nøkkel))));
    S = sumer(dager, innst);
    lagrePeriode(jobb.navn, per, manuell, svar, false);
  };
  const lagHtml = (y, kun) =>
    byggOversiktHtml({
      sted: jobb.navn,
      fra: per.fra,
      til: per.til,
      dager,
      S,
      innst,
      svar,
      manuell,
      y,
      kun: !!kun,
      antallLogg: lastLogg().length,
      test: TESTMODUS,
      forrige: sammenlignTekst(jobb.navn, nf.fra, S, dager),
      antallAvvik: lås ? 0 : finnAvvik(dager, jobb.navn, per).length,
      dataTil: alleBesøk.length ? alleBesøk[alleBesøk.length - 1].end : null,
      datafil: sti ? sti.split("/").pop() : uten ? "uten tidslinje" : "låst kopi",
      låst: erLåst() ? (hentLås(jobb.navn, nf.fra, nf.til) || lås.e) : null,
      låsModus: !!lås,
      notat: nøk => {
        const n = hentNotat(jobb.navn, nøk);
        return { tekst: notatTekstAlle(n), bilder: n.bilder.map(b => ({ url: tumUrl(b.id) })) };
      },
    });
  beregn();

  // Dagsvalg: åpnes på nytt etter kart, manuell registrering og rapport, så tallene alltid er ferske
  const åpneDag = async nøk => {
    for (;;) {
      beregn();
      const d = dager.find(x => x.nøkkel === nøk);
      const rd = rå.find(x => x.nøkkel === nøk);
      if (!d || !rd) return;
      if (erLåst()) {
        const la = new GAlert();
        la.title = `${UKEDAG[d.dato.getDay()]} ${dm(d.dato)} · ${tidMs(d.timerMs)}`;
        la.message = "🔒 Perioden er låst. Kun visning.";
        la.addAction("Vis rute på kart");
        const lv = await sheetMedAvbryt(la, 1, "Lukk");
        if (lv === 0) await visRute(d, rd, alleBesøk, rute, jobb, innst);
        return;
      }
      const r = await redigerDag(d, manuell, {
        kart: () => visRute(d, rd, alleBesøk, rute, jobb, innst),
        dag: async () => {
          const etter = () => {
            lagManuellDag(nøk);
            beregn();
          };
          const initFn = () => {
            beregn();
            const dd = dager.find(x => x.nøkkel === nøk);
            const r2 = rå.find(x => x.nøkkel === nøk);
            if (!dd || !r2) return null;
            const tl = !r2.manuellDag;
            return {
              start: hm(dd.rader[0].inn),
              slutt: hm(dd.rader[dd.rader.length - 1].ut),
              lunsj: dd.lunsjMin,
              total: Math.round(dd.timerMs / MIN),
              tl,
            };
          };
          await dagsside(jobb.navn, nøk, initFn, etter);
        },
        steder: async () => {
          const r = ruteFor(rd, alleBesøk, rute, jobb, innst.hjem);
          const st = r.stopp.filter(s => s.rolle === "annet");
          if (!st.length) await melding("Ingen andre steder", "Fant ingen andre steder enn hjem og jobb denne dagen.");
          else {
            await velgOgGiNavn(st, innst);
            await byggStedTekster(rå, innst);
            await oppdaterStedsindeks(rå, innst, jobb.navn);
          }
        },
        slett: async () => {
          const ok = await slettDag(jobb.navn, nøk, !rd.manuellDag);
          if (ok) {
            if (!rd.manuellDag) manuell[nøk] = { hopp: true };
            else delete manuell[nøk];
            lagManuellDag(nøk);
          }
          return ok;
        },
      });
      if (r !== "igjen") return;
    }
  };
  const utfør = async (type, nøkkel) => {
    dbg(`handling ${type}`);
    try {
      if (erLåst() && ["notat", "manuellDag", "stempel", "innst"].includes(type)) {
        await låstMelding();
      } else if (type === "las") {
        await låsKnapp();
      } else if (type === "avvik") {
        await visAvvik(dager, jobb.navn, per);
      } else if (type === "dag") {
        await åpneDag(nøkkel);
      } else if (type === "notat") {
        const d = dager.find(x => x.nøkkel === nøkkel);
        if (d) await åpneDag(nøkkel);
      } else if (type === "bilde") {
        const [nk, ix] = nøkkel.split("~");
        const b = hentNotat(jobb.navn, nk).bilder[parseInt(ix, 10)];
        if (b) await QuickLook.present(bildeSti(b.id, false), false);
      } else if (type === "innst") {
        await redigerInnstillinger(innst, klynger);
      } else if (type === "pdf") {
        if (await sikreOpplysninger()) {
          const c3 = ctx(true);
          if (innst.kartIPdf !== false) {
            try {
              c3.kart = await byggKart(dager, rå, alleBesøk, rute, jobb, innst);
            } catch (e) {
              dbg("kart til pdf feilet: " + (e && e.message ? e.message : e));
            }
          }
          await lagreFil(byggPdf(dager, c3, "privat"), filnavn("pdf", " (privat)"), innst);
        }
      } else if (type === "pdfAg") {
        if ((lås || (await sjekkAvvik(dager, jobb.navn, per))) && (await sikreOpplysninger(false))) {
          if (await lagreFil(byggPdf(dager, ctx(), "arbeidsgiver"), filnavn("pdf"), innst)) await spørSendt(jobb.navn, per, "pdfAg", lås ? null : låsNå);
        }
      } else if (type === "xlsx") {
        if ((lås || (await sjekkAvvik(dager, jobb.navn, per))) && (await sikreOpplysninger())) {
          if (await lagreFil(byggTimelisteXlsx(dager, ctx()), filnavn("xlsx"), innst)) await spørSendt(jobb.navn, per, "xlsx", lås ? null : låsNå);
        }
      } else if (type === "rapport") {
        const v = new GAlert();
        v.title = "Dagsrapport";
        v.addAction("Til arbeidsgiver");
        v.addAction("Privat (med automatiske notater)");
        v.addAction("Avbryt");
        v.addCancelAction("Lukk");
        const i = await visSheet(v);
        if (i >= 0 && i < 2 && (await sikreOpplysninger(false))) {
          const ag = i === 0;
          const c2 = Object.assign(ctx(), { vedlegg: rapportVedlegg(ag) });
          const lagret = await lagreFil(
            byggPdf(dager, c2, ag ? "rapportAg" : "rapport"),
            `Dagsrapport ${jobb.navn} ${dagNøkkel(per.fra)} – ${dagNøkkel(new Date(per.til.getTime() - 1))}${ag ? "" : " (privat)"}.pdf`,
            innst
          );
          if (ag && lagret) await spørSendt(jobb.navn, per, "rapportAg", lås ? null : låsNå);
        }
      } else if (type === "logg") {
        await visLogg(jobb.navn, per, lås ? null : låsNå);
      } else if (type === "manuellDag") {
        const dp = new DatePicker();
        dp.initialDate = new Date();
        let valgt = null;
        try {
          valgt = await dp.pickDate();
        } catch (e) {}
        if (valgt) {
          const nøk = dagNøkkel(valgt);
          if (nøk < dagNøkkel(per.fra) || nøk > dagNøkkel(new Date(per.til.getTime() - 1))) await melding("Utenfor perioden", "Datoen ligger utenfor perioden du har valgt.");
          else {
            lagManuellDag(nøk);
            beregn();
            const d = dager.find(x => x.nøkkel === nøk) || { nøkkel: nøk, dato: datoFraNøkkel(nøk) };
            await manuellDialog(jobb.navn, d, rå.find(x => x.nøkkel === nøk) || null);
            lagManuellDag(nøk);
            beregn();
            if (!rå.find(x => x.nøkkel === nøk)) await melding("Dagen er ikke lagt til", "Sett både start og slutt for å legge til en dag som ikke finnes i tidslinjen.");
            else await åpneDag(nøk);
          }
        }
      } else if (type === "stempel") {
        const a = new GAlert();
        a.title = "Stemple";
        a.addAction("Stemple inn …");
        a.addAction("Stemple ut …");
        a.addAction("Start/bytt prosjekt …");
        const v = await sheetMedAvbryt(a, 3, "Lukk");
        if (v === 0) await stempleInn(jobb.navn);
        else if (v === 1) await stempleUt(jobb.navn);
        else if (v === 2) await byttProsjekt(jobb.navn);
        if (v >= 0) lagManuellDag(dagNøkkel(new Date()));
      } else if (type === "prosjektrapport") {
        await prosjektRapportDialog(jobb.navn, innst, per);
      }
    } catch (e) {
      try {
        await melding("Noe gikk galt", String(e && e.message ? e.message : e));
      } catch (e2) {}
    }
    beregn();
    dbg(`handling ${type} ferdig`);
    await synkHvisSkitten(innst0);
  };

  // --- Enkel meny (standard): bare dialoger, ingen trykk i nettside ---
  const sisteDag = new Date(per.til.getTime() - 1);
  const dagerMeny = async () => {
    for (;;) {
      beregn();
      const a = new GAlert();
      a.title = "Dager";
      a.message = "Velg en dag for å endre tider, se rute, eller legge til notat og bilder.";
      dager.forEach(d => {
        const n = hentNotat(jobb.navn, d.nøkkel);
        const tid = `${hm(d.rader[0].inn)}–${hmUt(d.rader[d.rader.length - 1].ut, d.dato)}`;
        a.addAction(`${UKEDAG[d.dato.getDay()]} ${dm(d.dato)} · ${tid} · ${tidMs(d.timerMs)}${d.hopp ? " (utelatt)" : ""}${n.tekst || n.felles || n.pnotater.length || n.bilder.length ? " ✎" : ""}`);
      });
      const v = await sheetMedAvbryt(a, dager.length, "Tilbake");
      dbg(`dagvalg ${v}`);
      if (v < 0) return;
      await utfør("dag", dager[v].nøkkel);
    }
  };
  const visOversikt = async () => {
    const w = new WebView();
    w.shouldAllowRequest = r => String(r.url).indexOf("tidpaasted://") !== 0;
    await w.loadHTML(lagHtml(0, true));
    await presenterVV(w);
  };
  const enkelMeny = async () => {
    for (;;) {
      beregn();
      const a = new GAlert();
      a.title = `${TESTMODUS ? "🧪 " : ""}${jobb.navn}: ${tidMs(S.timer)}`;
      a.message = `${dm(per.fra)} – ${dmy(sisteDag)} · ${dager.filter(d => !d.hopp).length} dager${innst.sats ? " · " + kr(S.sum) : ""}${alleBesøk.length ? "\nData t.o.m. " + dmy(alleBesøk[alleBesøk.length - 1].end) : "\nUten tidslinje"}${sammenlignTekst(jobb.navn, nf.fra, S, dager) ? "\n" + sammenlignTekst(jobb.navn, nf.fra, S, dager) : ""}`;
      const valg = [
        ["Se oversikt (kort og kart)", "oversikt"],
        ["Dager: endre, rute, notat og bilder", "dager"],
        ["PDF – arbeidsgiver", "pdfAg"],
        ["PDF – privat", "pdf"],
        ["Regneark (.xlsx)", "xlsx"],
        ["Dagsrapport (PDF)", "rapport"],
        ["Prosjektrapport (PDF)", "prosjektrapport"],
        ["Innsendingslogg", "logg"],
        ["Sjekk avvik", "avvik"],
        [erLåst() ? "🔒 Lås opp perioden" : "Lås perioden", "las"],
        ["Innstillinger", "innst"],
      ];
      valg.forEach(x => a.addAction(x[0]));
      const v = await sheetMedAvbryt(a, valg.length, "Avslutt");
      dbg(`hovedvalg ${v}`);
      if (v < 0) return;
      const t = valg[v][1];
      if (t === "oversikt") await visOversikt();
      else if (t === "dager") await dagerMeny();
      else await utfør(t, "");
    }
  };

  if (!innst.enkelVisning) await grafiskSide(y => lagHtml(y), utfør, () => JSON.stringify([manuell, svar, innst, lastNotater(), lastLogg(), lastMan()]));
  else await enkelMeny();
}

await main();

