# Beállítások és adathiányok: kutatási eredmények (B1, B2, B6, B7)

A [settings-and-data-gaps.md](settings-and-data-gaps.md) B szakaszának kutatási tételei. A mérések egy Apple M5 Pro gépen, `uid 501` (nem root) felhasználóval, írásvédett IOKit/IOReport/SMC hívásokkal készültek. A mérőprogramok eldobhatók voltak (`/tmp`), a repóban nem maradt belőlük semmi. Ami nem mérés, hanem következtetés, azt külön jelöli a szöveg.

## Összefoglaló

| Tétel | Eredmény                                                                     | Döntés                                                                                             |
| ----- | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| B1    | A DVFS-rezidencia root nélkül olvasható, de a frekvenciatábla nem hiteles    | A `cpu.frequency.*` macOS-en nem megy ki (kész). Effektív frekvencia: nem implementáltuk.          |
| B2    | Csak a `GPU Energy` csatorna fut root nélkül, a többi 0 marad                | A „Permission missing” szöveg helyes. Konkrét útmutató kell a UI-ba, a gyűjtőn nincs mit javítani. |
| B6    | A ventilátor-kulcsok root nélkül olvashatók (`FNum`, `F0Ac`, `F0Mx`, `F0Mn`) | Megvalósítható külön feladatként: `fan.<n>.rpm` metrika.                                           |
| B7    | Az USB-s külső meghajtón nincs késleltetés és nincs SMART                    | Nincs forrás. A Storage tab mondja ki az okot a kötetnél.                                          |

## B1: magonkénti órajel macOS-en

**Gyökérok.** A `sysinfo` `cpu.frequency()` Apple Siliconon a névleges értéket adja (itt 4608 MHz), nem a valós órajelet. Ezért a `cpu.frequency.*` mindig ugyanazt mutatta.

**Megoldott rész.** `client/src/metrics.rs`: `CORE_CLOCK_IS_MEASURED` és `core_clock()`. macOS-en a `cpu.frequency.*` nem kerül a mintába, mert hiányzó érték soha nem lehet hamis állandó. Más platformon nincs változás. Teszt: `metrics.rs` unit tesztek.

**Mit mértünk az effektív frekvenciáról.**

- Az IOReport `CPU Stats` csoport 130 csatornát ad root nélkül, köztük a `CPU Core Performance States` csoportot (magonként egy csatorna, például `MCPU00`..`MCPU05`) és a `CPU Complex Voltage States` csoportot (klaszterenként).
- A csatornák állapotrezidenciát adnak: `DOWN`, `IDLE`, majd `V0P14`, `V1P13`, ... alakú állapotok. Két minta különbsége alapján az egyes állapotokban töltött idő számolható, vagyis a **rezidencia** root nélkül rendelkezésre áll.
- Az állapotok sorszámát frekvenciára a `pmgr` IORegistry eszköz `voltage-statesN` táblái fordítanák (a klaszterek állapotszáma egyezik: két 15 állapotú Performance klaszter és egy 20 állapotú Super klaszter, a 20 elemű `voltage-states5` táblával). A tábla 8 bájtos párokból áll (két little-endian u32).
- **Itt akad el.** A párok első mezője az állapotok előrehaladtával csökken (50103, 40454, 33098, 28593, 25401, ...), a másodiké nő (640, 675, 710, 740, 770, ...). Az első mező tehát nem Hz és nem MHz, hanem valamilyen fordított arányú vagy skálázott kódolás. Régebbi SoC-ken Hz volt. Referenciaérték (ismert frekvencia ugyanarra az állapotra) nélkül a leképezés találgatás, ezért a számolt effektív frekvenciát nem lehet megbízhatónak nevezni.

**Következtetés.** Az effektív frekvencia nincs implementálva, mert a tábla kódolása M5-ön nem ellenőrizhető root és külső referencia nélkül. Egy rossz skálázás ugyanazt a hibát vinné vissza, amit B1 megszüntetett (hihetően kinéző, de hamis szám). A rezidencia (állapotban töltött idő aránya) viszont megbízható, ezért addig is kiadható **frekvencia nélküli terhelésprofilként** (például „idő a legmagasabb három állapotban”), ha a UI-nak erre szüksége van.

**Javasolt következő lépés (külön feladat).** Megerősíteni a kódolást: ugyanazon a gépen egy ismert, rögzített frekvenciára kényszerített terhelés (vagy a `powermetrics` kimenete, ami root-ot igényel, így egyszeri kézi mérés) mellett összevetni az állapotsorszámot a táblával. Ha a kódolás igazolt, az effektív frekvencia = Σ(rezidencia_i × frekvencia_i) / Σ(rezidencia_i) az aktív állapotokra (`DOWN` és `IDLE` nélkül).

## B2: Apple Silicon CPU/DRAM/ANE energia

**Mérés.** Az `Energy Model` IOReport csoport 364 csatornát ad root nélkül. Két mintát véve 500 ms távolsággal és a különbségüket képezve:

- `GPU Energy`: a számláló nő (kb. 83 és 96 millió nJ egy-egy 500 ms-os ablakban a mérések során).
- Minden más csatorna (`CPU Energy`, `MCPU0_*`, `MCPU1_*`, `PACC_*`, `PCPM`, `ANE0`, `DRAM0`, `DISP0`, `DISPEXT0`, SRAM csatornák) **0 mJ** marad, miközben a gép dolgozott.

**Következtetés.** A mostani „counter does not advance” logika helyesen ismeri fel a helyzetet, a „Permission missing” felirat pontos: a CPU-, DRAM-, ANE- és kijelzőenergia-számlálók nem-root folyamat számára nem lépnek előre. (A gyűjtő kódjában nincs hiba, amit javítani kellene. Hogy root alatt ezek növekednek-e, itt nem lett mérve, mert root-ot nem használtunk. Ez következtetés a szokásos eszközök viselkedéséből, nem saját mérés.)

**Javasolt teendő (UI szöveg, W3/W1 hatáskör).** A szöveg adjon konkrét útmutatót: a CPU-, DRAM- és ANE-teljesítmény mérése emelt jogú helper folyamatot igényel, amíg ilyen nincs, csak a GPU teljesítménye mérhető. A GPU-érték ettől függetlenül jelenjen meg.

## B6: ventilátoradat

**Mérés.** Az `AppleSMC` felhasználói klienst (`IOServiceOpen`, nem root) megnyitva:

- `FNum` (`ui8`) = 2 (két ventilátor).
- `F0Ac` (`flt`, aktuális fordulatszám) = 1352, `F0Mx` = 5349, `F0Mn` = 1350, `F0Tg` (cél) = 1350. A második ventilátoron `F1Ac` = 1462.
- A típus `flt`, 4 bájt, little-endian IEEE 754.
- A klasszikus hőmérsékleti kulcsok (`TC0P`, `Tp01`) **nem léteznek** ezen a SoC-on (az SMC „key not found” választ ad), a hőmérséklet-kulcsok neve SoC-családonként más.

**Következtetés.** A fordulatszám root nélkül olvasható. Megvalósítási terv külön feladatban: `fan.<n>.rpm` (a `FNum` alapján, `0..FNum`), opcionális `fan.<n>.min`/`.max` a `F<n>Mn`/`F<n>Mx` kulcsokból. Ha `FNum == 0` (ventilátor nélküli gép, például MacBook Air), a Thermals csoport mondja ki, hogy nincs ventilátor. A gyűjtőben jelenleg nincs `AppleSMC` kliens, ezért ez új, kis IOKit modul (`IOServiceOpen`, `kSMCReadKeyInfo`, `kSMCReadBytes`). Kulcsonként egy-egy hívás, ezért a költség elhanyagolható.

## B7: külső meghajtó (`/Volumes/Games`)

**Azonosítás.** `diskutil info`: `disk11s1`, APFS, protokoll **USB**, SSD, `Device Location: External`, **SMART Status: Not Supported**.

**IOKit blokkstatisztika.** A belső NVMe-nek az `IOBlockStorageDriver` `Statistics` szótára tartalmaz `Bytes`, `Operations`, `Total Time` és `Latency Time` mezőket (a `Latency Time` ott is 0). A külső meghajtó `IOMedia` környezetében csak négy számláló látszik (`Operations (Read/Write)`, `Bytes (Read/Write)`), `Total Time` nélkül. Ebből az **átviteli sebesség és az IOPS számolható, az átlagos késleltetés nem** (nincs mit osztani). Megjegyzés: a statisztikaszótár és az `IOMedia` összerendelését az `ioreg` szöveges kimenetéből közelítettük, a végleges megvalósítás a szülő–gyerek viszony szerint kösse a `disk11` BSD névhez.

**SMART.** `smartctl 7.5` (`/opt/homebrew/bin/smartctl`):

- `smartctl -a /dev/disk11`: `Smartctl open device: /dev/disk11 failed: Operation not supported by device`.
- `smartctl -d sat -a /dev/disk11` és `-d scsi`: a macOS nem ad SCSI/ATA áteresztést ehhez a hídhoz, ezért az eszköz „Not a device of type” hibával elutasít.
- A macOS-hez nincs beépített SAT áteresztő illesztőprogram. A SMART kiolvasásához harmadik féltől származó kernel/driverkit kiegészítés kellene, ami a gyűjtő hatókörén kívül esik.

**Következtetés.** Nincs forrás a SMART-ra és a késleltetésre ezen a hídon. A Storage tab ezeknél a köteteknél mondja ki az okot („Az USB-híd nem továbbít SMART-adatot” és „A meghajtó nem ad kiszolgálási idő számlálót”), ne hagyjon üres mezőt. Ha a külső kötet az `IOBlockStorageDriver` négy számlálóját adja, az átvitel és az IOPS megjeleníthető. Ez külön, kicsi implementációs feladat a `disk_activity.rs` meglévő IOKit-olvasására építve.

## Nyitott kérdések

1. B1: elérhető-e referencia a M5 `voltage-statesN` kódolásához (egyszeri, kézi `powermetrics` mérés root-tal)? Enélkül marad a frekvencia nélküli rezidencia.
2. B2: kell-e emelt jogú helper (`launchd` daemon) a CPU/DRAM/ANE energiához, vagy elég a szöveg? Ez termékdöntés.
3. B6: melyik felület mutassa a ventilátor-fordulatot (Thermals csoport), és kell-e `min`/`max` sáv?
