# Møbelstopp – prosjekt og timeregistrering

- `index.html` – sjefens prosjektside (GitHub Pages). Viser bare prosjekt, underkategori, timer, notater og bilder.
- `Timeregistrering.js` – selve Scriptable-scriptet (bygges fra kildefilene).
- `Timeregistrering-loader.js` – lite lastescript. Lim det inn i Scriptable som «Timeregistrering»; det henter siste versjon herfra.

## Oppsett
1. **Pages:** Settings → Pages → Deploy from a branch → `main` / `(root)`. Siden ligger da på `https://strkr-cmd.github.io/Mobelstopp/`.
2. **Private repo:** `mobelstopp-prosjekt` (delt, sjefen er samarbeidspartner) og `mobelstopp-privat` (bare du).
3. **Token (ansatt):** fine-grained token med lese og skrive «Contents» på begge private repo. Legges inn i scriptet under Innstillinger → Synk med GitHub.
4. **Token (sjef):** eget fine-grained token, kun `mobelstopp-prosjekt`, lese og skrive «Contents». Limes inn på siden ved første innlogging.

## Filer i `mobelstopp-prosjekt`
| Fil | Skrives av |
|---|---|
| `ansatt/linjer.json`, `ansatt/prosjekter.json`, `ansatt/svar.json` | scriptet |
| `sjef/forslag.json`, `sjef/notater.json`, `sjef/prosjekter.json`, `sjef/bilder/*.jpg` | nettsiden |

Ingen skriver til samme fil. Timejusteringer fra sjefen er forslag som den ansatte godkjenner i scriptet.
