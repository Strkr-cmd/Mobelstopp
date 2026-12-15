// Timeregistrering – lastescript for Scriptable.
// Lim dette inn som et script med navnet «Timeregistrering». Det henter siste versjon fra GitHub
// (offentlig repo, bare kode) og lagrer en kopi lokalt, slik at det også virker uten nett.
const KILDE = "https://raw.githubusercontent.com/Strkr-cmd/Mobelstopp/main/Timeregistrering.js";
const fmL = FileManager.local();
const KOPI = fmL.joinPath(fmL.documentsDirectory(), "timereg_kjerne.js");
const AF = Object.getPrototypeOf(async function () {}).constructor;

async function hentSiste() {
  try {
    const r = new Request(KILDE + "?t=" + Date.now());
    r.timeoutInterval = 6;
    const kode = await r.loadString();
    if (!r.response || r.response.statusCode !== 200 || kode.indexOf("async function main") < 0) return null;
    new AF(kode); // feiler hvis koden ikke lar seg tolke, da beholdes forrige kopi
    return kode;
  } catch (e) {
    return null;
  }
}

let kode = null;
// Snarveier (args) skal ikke vente på nettet: bruk kopien hvis den finnes
const raskt = fmL.fileExists(KOPI) && args && (args.queryParameters && args.queryParameters.handling || args.shortcutParameter);
if (!raskt) {
  const ny = await hentSiste();
  if (ny) {
    const gammel = fmL.fileExists(KOPI) ? fmL.readString(KOPI) : "";
    if (ny !== gammel) fmL.writeString(KOPI, ny);
    kode = ny;
  }
}
if (!kode && fmL.fileExists(KOPI)) kode = fmL.readString(KOPI);
if (!kode) {
  const a = new Alert();
  a.title = "Fikk ikke hentet scriptet";
  a.message = "Koble til nett og prøv igjen. Første gang må scriptet hentes fra GitHub.";
  a.addAction("OK");
  await a.present();
} else {
  await new AF(kode)();
}
