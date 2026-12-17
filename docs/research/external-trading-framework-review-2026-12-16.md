# Ulkoisten kryptotreidauskehysten tekninen arvio Rahasampo Radarille

**Päiväys:** 16.12.2026  
**Kohderepositorio:** [Tontsa128/-ai-trading-pro](https://github.com/Tontsa128/-ai-trading-pro)  
**Tarkoitus:** selvittää, mitä Freqtradesta, Hummingbotista, NautilusTraderista ja Jessestä kannattaa oppia tai hyödyntää Rahasampo Radarissa.  
**Tarkastuksen rajaus:** lähdekoodirepojen metatiedot, julkaisut, lisenssit, virallinen dokumentaatio ja Rahasampo-repon nykyinen GitHub-tila. Ulkoisia botteja ei asennettu eikä ajettu. Mitään tuottavuutta tai live-toimivuutta ei ole testattu tässä tutkimuksessa.

## 1. Tiivistelmä ja päätös

**Suositus: ota Freqtrade ensisijaiseksi vertailumalliksi tutkimus- ja testausmenetelmille, älä Rahasampo-projektin uudeksi kaupankäyntimoottoriksi.**

Rahasampo sisältää jo oman selainkäyttöisen deterministisen signaalimoottorin, Binance Spot -markkinadatan, historiallista dataa, paper-testausta, signaalien eteenpäin arviointia ja erillisiä tutkimushaaroja. Ulkoisen botin tuominen kokonaisena kasvattaisi riippuvuuksia, lisenssiriskiä ja ylläpidon monimutkaisuutta sekä uhkaisi synnyttää kaksi eri totuutta signaaleista.

Parhaat siirrettävät ideat:

1. **Freqtrade:** lookahead- ja recursive-analysis, alempien aikatasojen backtest-tarkennus, strategian validointiputki ja suojamekanismien raportointi.
2. **Hummingbot:** order book -datan normalisointi, toteutettavuuden ja spreadin arviointi, modulaariset dataliittimet sekä selkeä erotus strategian, datan ja toimeksiannon elinkaaren välillä. Markkinatakausta tai toimeksiantojen lähettämistä ei tuoda Rahasampoon.
3. **NautilusTrader:** sama strategialogiikka tutkimus-/simulointiympäristöissä, tapahtumapohjainen data- ja tilamalli, täsmällinen tapahtumien järjestys, täyttöjen ja markkinatilanteiden realistisempi mallinnus. Kokonaisen Rust-moottorin käyttöönotto ei ole nyt perusteltua.
4. **Jesse:** selkeä strategiarakenne, toistettavat strategiatestit ja tutkimusraporttien jäljitettävyys. Sen live/paper-lisäosa vaatii erillisen lisenssiavaimen; sitä ei tarvita Rahasampo Radarissa.

**Ensimmäinen tekninen prioriteetti ei ole uusien signaalien lisääminen.** Se on backtestin, paper-keruun ja historiallisen analyysin yhdenmukaisuuden sekä datan laadun todentaminen. Uusia strategioita tai löysempiä kynnysarvoja ei pidä ottaa käyttöön ennen tätä.

## 2. GitHub-tilanne Rahasampo Radarissa

Tarkastettu repositorio: https://github.com/Tontsa128/-ai-trading-pro

GitHubin API:n tarkastus 16.12.2026:

- Oletushaara: `main`.
- Repositorio ei ole arkistoitu.
- Viimeisin main-haaran push: 12.12.2026.
- Repositoriossa ei ole määritelty GitHub-lisenssiä (`license: null`). Tämä on korjattava ennen ulkopuolisen koodin kopioimista tai projektin uudelleenjakelua.
- Avoimien PR:ien määrä vaihtelee. PR #58 on tämän tutkimuksen suositusten keskeinen toteutushaara.

### PR #58 – tärkein rinnakkainen työ

[PR #58: Unify paper and historical engines; add walk-forward hybrid shadow model](https://github.com/Tontsa128/-ai-trading-pro/pull/58)

PR on avoin eikä yhdistetty. Sen kuvauksen mukaan se sisältää:

- yhden versioidun päätösmoottorin (`rr-core-2026.12.12.4`);
- selain-, paper- ja historiakäytön yhdenmukaistamista;
- jokaisen suljetun kynttilän mark-to-market-equity- ja drawdown-seurannan;
- stale/future-data-suojaukset;
- erillisen walk-forward-hybridimallin, joka ei muuta BUY/WAIT/SELL-signaaleja eikä riskirajoja.

PR #58:n koodia ei ole yhdistetty main-haaraan eikä julkaistu tuotantoon. Sen sovelluskoodi commitissa `a0ac3268abf05c9dc908194120377f137b1bb6f4` läpäisi Vercelin esikatselurakennuksessa koko `npm test` -ketjun ja Pythonin 19 yksikkötestiä 16.12.2026; lokit vahvistavat kaikki läpäisseiksi. GitHub Actionsin oma runner-ongelma on edelleen erillinen: PR-ajot ja minimaalinen runner-probe epäonnistuvat ennen ensimmäistä vaihetta (`runner_id: 0`, `steps: []`). Lisäksi paper-data-haaran tuoreus on edelleen puutteellinen, joten testien läpäisy ei osoita strategian kannattavuutta tai jatkuvan paper-seurannan toimivuutta.

**Toimenpide:** tämän tutkimuksen ehdotukset on sovitettava PR #58:n kanssa. Älä toteuta rinnakkaista moottoria tai toista hybridimallia.

### Nykyinen arkkitehtuuri README:n perusteella

- Selain käyttää julkista Binance Spot -dataa; yksityisiä API-avaimia ei tarvita markkinadatan lukemiseen.
- Tuetut markkinat: BTC, ETH, SOL, BNB, XRP ja DOGE / USDT.
- Päätös on BUY / WAIT / SELL, ja virheellinen tai vanhentunut data estää signaalin.
- Selain ei lue käyttäjän saldoa eikä lähetä toimeksiantoja.
- Historiatesti on long-only spot -malli; historiallinen order book / spread ei ole täysin rekonstruoitu.
- Kahden tunnin paper-keruu käyttää julkista Binance-dataa.
- Erillinen 5s/15s-tutkimuspolku käyttää WebSocketia ensisijaisesti, mutta REST-sampled-hinnat eivät ole oikeita trade-by-trade-kynttilöitä.
- Historiallinen arkisto ja eteenpäin tehtävä signaalien arviointi ovat erillisiä tutkimusputkia.

Nämä ovat järkeviä rajoja. Älä poista WAIT-tilaa tai muuta olemassa olevia spread-, volyymi-, ADX- tai riskirajoja ulkoisten bottien esimerkkien perusteella.

## 3. Neljän projektin vertailu

GitHubin repositoriometatiedot ja viimeisimmät julkaisut tarkistettiin 16.12.2026. Tähtimäärät ovat suuntaa-antavia GitHubin tarkastushetken arvoja, eivät laatumittareita.

| Projekti | Lisenssi | Tarkastettu viimeisin julkaisu / aktiivisuus | Vahvuus | Soveltuvuus Rahasampoon |
|---|---|---|---|---|
| Freqtrade | GPL-3.0 | 2026.11, 30.11.; committeja 14.12. | Backtest, dry-run, strategiat, lookahead/recursive-analyysit | **Erittäin hyvä menetelmämalli** |
| Hummingbot | Apache-2.0 | v2.18.0, 18.11.; repo päivittynyt 9.12. | Order book, liittimet, executorit, markkinatakaus | **Hyvä data- ja arkkitehtuurimalli** |
| NautilusTrader | LGPL-3.0 | v2.0.0rc11, 14.12.; aktiivisia committeja 16.12. | Tapahtumapohjainen Rust-moottori, backtest/live-rakenne | **Hyvä pitkän aikavälin vertailukohta** |
| Jesse | MIT | 3.7.5, commit 14.12. | Python-strategiat, tutkimus ja testaus | **Hyvä rajattujen ideoiden lähde** |

### 3.1 Freqtrade

Virallinen repo: https://github.com/freqtrade/freqtrade  
Virallinen dokumentaatio: https://www.freqtrade.io/en/stable/

**Mitä kannattaa tutkia ja soveltaa:**

- Lookahead-analysis: testaa, muuttuvatko indikaattorit tai signaalit, kun strategia lasketaan rajatulla historiadatalla. Tämä auttaa havaitsemaan tulevaisuustiedon vuotamisen.
- Recursive-analysis: tarkistaa, muuttuuko rekursiivisten indikaattorien viimeisin arvo historiapituuden vaihtuessa. Tämä on tärkeää, koska backtestin ja live-datan käytettävissä oleva lämmittelyhistoria voi erota.
- Timeframe-detail: käyttää pienempää aikatasoa avoimen position sisäisten stop/target-tapahtumien tarkempaan simulointiin.
- Backtest-raportin toistettavuus: strategia, asetukset, datan aikaväli ja tulokset tallennetaan analysoitavaksi.
- Suojamekanismit ja dry-run: riskirajojen ja toimintakatkojen testaus ilman oikeita toimeksiantoja.

**Rahasampo-toteutus:**

A. Lisää erillinen lookahead/prefix-invariance-validointi nykyiselle indikaattori- ja signaalimoottorille. Laske jokaisen aikaleiman tulos vain siihen mennessä saatavilla olevasta datasta ja vertaa sitä koko aineiston laskentaan.

B. Lisää recursive-stability-testi esimerkiksi 250, 500 ja 1 000 kynttilän syötteillä. Testi raportoi erot EMA/RSI/ATR/ADX/VWAP-arvoissa ja estää julkaisun, jos erot ylittävät määritellyn toleranssin.

C. Historiatestiin alempi aikataso vain, kun oikeaa historiallista dataa on saatavilla. 1h-signaalin tarkennus 5m- tai 1m-datalla voi parantaa stop/target-simulaatiota. Älä korvaa puuttuvaa trade-dataa REST-kyselyistä interpoloiduilla tai nollavolyymisillä kynttilöillä.

D. Tallenna jokaisesta testiajosta moottoriversio, Git commit SHA, datan manifesti, aikavyöhyke, aikaväli, kustannusoletukset ja strategian asetukset.

**Mitä ei kopioida:** Freqtraden GPL-3.0-koodia ei pidä siirtää suoraan Rahasampo-repoon ilman erillistä lisenssi- ja jakeluoikeuksien arviointia. Hyödynnetään yleisiä testausmenetelmiä ja dokumentoituja ideoita, ei kopioida toteutusta.

### 3.2 Hummingbot

Virallinen repo: https://github.com/hummingbot/hummingbot  
Virallinen dokumentaatio: https://hummingbot.org/docs/

Hummingbot käyttää Apache-2.0-lisenssiä. Sen dokumentaatio kuvaa modulaariset liittimet sekä strategioiden, controllerien ja executorien erottelun. Uudempi arkkitehtuuri sisältää myös erillisen API:n, Dashboardin ja AI-agenttikerroksen.

**Mitä kannattaa tutkia ja soveltaa:**

- Order book -tason bid/ask, spread ja syvyys.
- Markkinadatan adapterit, joiden rajapinta ei riipu yksittäisestä pörssistä.
- Erottelu: markkinadata → analyysi → riskitarkastus → päätös → raportointi.
- Tapahtumien ja datavirran tilan seuranta: yhteys, viimeisin viesti, viive, katkos ja palautuminen.

**Rahasampo-toteutus:**

A. Tee yhtenäinen read-only order-book -snapshot-rakenne: symboli, bid/ask, syvyys, tapahtuma-aika, vastaanottoaika, lähde ja freshness-status.

B. Laske spreadin lisäksi yksinkertainen slippage-/market-impact-arvio eri USDT-kokoisille hypoteettisille positioille. Käytä vain todellista order book -dataa ja näytä, milloin syvyys ei riitä.

C. Erota datan laatu ja signaalin laatu toisistaan. Esimerkiksi WAIT voi johtua markkinatilanteesta tai datan epäluotettavuudesta; nämä pitää näyttää eri syinä.

**Mitä ei kopioida:** markkinatakaus, grid/DCA-executorit, arbitraasin toteutus tai toimeksiantojen elinkaari eivät kuulu nykyiseen Rahasampo-tuotteeseen. Hummingbotin markkinatakaus ei myöskään automaattisesti tarkoita yksinkertaista tai vähäriskistä skalppausta.

Apache-2.0 sallii laajan uudelleenkäytön lisenssin ehtojen, tekijänoikeus- ja NOTICE-ilmoitusten sekä muutosten dokumentoinnin puitteissa. Mahdolliset kopioitavat komponentit on silti tarkistettava erikseen.

### 3.3 NautilusTrader

Virallinen repo: https://github.com/nautechsystems/nautilus_trader  
Virallinen dokumentaatio: https://nautilustrader.io/docs/latest/

NautilusTraderin ydin on Rust-pohjainen ja Python-komponentit käyttävät samaa Rust-moottoria PyO3-rajapinnan kautta. Dokumentaatio painottaa saman strategia-/suorituslogiikan käyttöä backtestissä ja live-ympäristössä. Versio 2.0 oli tarkastushetkellä julkaisuehdokas rc11, ei vakaa 2.0-julkaisu.

**Mitä kannattaa tutkia ja soveltaa:**

- Tapahtumapohjainen käsittely, jossa markkinatapahtumat käsitellään aikajärjestyksessä.
- Selkeä ero markkinatapahtuman ajan, vastaanottoajan ja päätösajan välillä.
- Tilojen ja tapahtumien audit trail.
- Backtestin ja paper-ajon yhteinen päätöslogiikka.
- Täyttöjen, osittaisten täyttöjen, viiveiden ja pörssikatkosten mallintaminen tutkimuksessa.

**Rahasampo-toteutus:**

A. Tee nykyiseen paper- ja historiaputkeen yhteinen tapahtumamalli (market event, validated snapshot, decision, hypothetical entry/exit, report).

B. Lisää replay-testi: sama tallennettu tapahtumajono ja sama moottoriversio tuottavat samat päätökset ja raportin.

C. Lisää paper-simulaatioon tapahtumajärjestyksen, viiveiden ja epävarmojen täyttöjen tutkimus myöhemmässä vaiheessa.

**Mitä ei kopioida nyt:** koko NautilusTrader-moottorin tai Rust/PyO3-kerroksen lisääminen olisi suhteeton muutos nykyiseen JavaScript/Python-rakenteeseen. LGPL-3.0 vaatii erillisen lisenssitarkastelun ennen koodin linkittämistä tai muokkaamista. V2:n Rust API on dokumentaation mukaan aktiivisessa kehityksessä.

### 3.4 Jesse

Virallinen repo: https://github.com/jesse-ai/jesse  
Live trading -dokumentaatio: https://docs.jesse.trade/docs/livetrade

Jessen ydinkoodin lisenssi on MIT. GitHubissa viimeisin tarkastettu commit 14.12.2026 ilmoitti version 3.7.5 korjauksen. Live- ja paper-kaupankäynnin virallinen lisäosa edellyttää Jesse.Trade-tililtä hankittavaa lisenssiavainta.

**Mitä kannattaa tutkia ja soveltaa:**

- Strategian ja indikaattorien selkeä erottelu.
- Strategian parametrien ja versioiden tallentaminen.
- Reitit, aikatasot ja testitulokset toistettavassa muodossa.
- Strategioiden vertaaminen samoilla data- ja kustannusoletuksilla.

**Rahasampo-toteutus:** luo tutkimusstrategioille oma metadata- ja raporttimuoto. Jokainen strategiaehdokas saa version, parametrit, datan tunnisteen ja testituloksen. Vertailu tapahtuu samalla aineistolla, samalla aikajaksolla ja samoilla kustannuksilla.

**Mitä ei kopioida:** Jesse Live -pluginia ei tarvita, eikä sen lisenssiavainta pidä lisätä Rahasampoon. MIT-lisenssin koodin uudelleenkäyttö edellyttää alkuperäisten tekijänoikeus- ja lisenssi-ilmoitusten säilyttämistä.

## 4. Priorisoitu toteutus Rahasampoon

### P0 – ennen uusia strategioita

1. **Yksi päätösmoottori:** varmista PR #58:n kautta, että selain, paper ja backtest käyttävät samaa versioitua ydintä.
2. **Lookahead-testit:** prefix-invariance jokaiselle indikaattorille ja signaalille.
3. **Recursive-stability:** testaa tuloksen vakaus eri historiapituuksilla.
4. **Datan aikaleimat:** event time, available-at time, received-at time ja decision time erikseen.
5. **Toistettavat testiraportit:** commit SHA, engine version, data manifest, parametrit, fee/slippage ja tulokset.
6. **CI:n todellinen suoritus:** testin pitää näkyä GitHub Actions -runnerilla suoritettuna, ei pelkkänä workflow-tiedoston olemassaolona.

### P1 – markkinan toteutettavuus ja backtestin realismi

1. Order book -snapshot ja freshness-validointi.
2. Syvyyteen perustuva slippage-arvio eri positioarvoilla.
3. Pienemmän aikavälin historiallinen data stop/target-tapahtumien tarkentamiseen.
4. Osittaisen täytön, spreadin muutoksen ja viiveen paper-simulaatio.
5. Kustannusherkkyysanalyysi: fee, slippage ja spread skenaarioina.
6. Markkinatilojen analyysi: trendi, range, korkea volatiliteetti ja heikko likviditeetti – ilman automaattista kynnysarvojen löysentämistä.

### P2 – tutkimus ja mallien arviointi

1. Walk-forward- ja out-of-sample-arviointi.
2. Random-entry- ja buy-and-hold-vertailut samalla aikavälillä.
3. Triple-barrier-tulosten ja signaalien kypsymisen seuranta.
4. Varovainen kalibrointi ja mallin drift-seuranta.
5. Shadow-malli pysyy erillisenä eikä saa muuttaa signaaleja ennen erillistä näyttöä ja hyväksyntää.

### P3 – mahdollinen myöhempi tekninen laajennus

Vasta jos nykyinen järjestelmä kasvaa selvästi nykyistä suuremmaksi: arvioi NautilusTraderia erillisenä replay/backtest-tutkimuspalveluna. Älä korvaa nykyistä moottoria ilman mitattua hyötyä, migraatiosuunnitelmaa ja vertailutestejä.

## 5. Testit, joilla hyöty todistetaan

Jokainen uusi ominaisuus hyväksytään vasta, kun seuraavat testit ovat olemassa:

- Prefix-invariance: aiempi päätös ei muutu, kun myöhempiä kynttilöitä lisätään.
- Recursive stability: indikaattorin arvo ei muutu kohtuuttomasti historiapituuden vaihtuessa.
- Closed-candle-only: avoin kynttilä ei voi synnyttää BUY/SELL-signaalia.
- Replay determinism: sama tapahtumajono ja moottoriversio tuottavat samat tulokset.
- Data freshness: stale, future, duplicate, gap ja invalid OHLCV estävät signaalin.
- Order-book sanity: tyhjä, ristiriitainen tai vanhentunut order book ei tuota toteutettavuusarviota.
- Cost sensitivity: raportti näyttää, jos oletettu etu katoaa realistisilla kuluilla.
- No hidden execution: testit varmistavat, ettei järjestelmään ole lisätty order submission -polkua, yksityisiä kaupankäyntiavaimia tai leverage/short-toteutusta.
- Regression: nykyiset BUY/WAIT/SELL-kynnykset ja riskirajat eivät muutu tutkimusominaisuuden mukana.

**Hyväksymiskriteeri:** ominaisuus ei saa parantaa vain yhtä backtest-lukua. Sen on parannettava mittauksen luotettavuutta tai osoitettava vakaata hyötyä erillisessä out-of-sample- ja paper-seurannassa.

## 6. Lisenssi- ja toimitusketjuriskit

| Projekti | Lisenssi | Käytännön huomio |
|---|---|---|
| Freqtrade | GPL-3.0 | Älä kopioi koodia Rahasampoon ennen yhteensopivuus- ja jakeluarviota. |
| Hummingbot | Apache-2.0 | Uudelleenkäyttö mahdollista ehtojen ja NOTICE-ilmoitusten mukaisesti; tarkista tiedostokohtaiset lisenssit. |
| NautilusTrader | LGPL-3.0 | Linkitys/muokkaus ja jakelu vaativat LGPL-ehtojen arvioinnin. |
| Jesse | MIT | Säilytä copyright- ja lisenssi-ilmoitukset; live-plugin on erillinen lisensoitu tuote. |
| Rahasampo Radar | Ei määritelty | Määrittele projektin lisenssi ennen ulkopuolisen koodin ottamista tai tuotteen jakelua. |

Turvallisuuskäytännöt:

- Käytä vain virallisten organisaatioiden repoja ja virallisia julkaisuja.
- Tarkista tagin allekirjoitus, julkaisu ja riippuvuuksien lockfilet.
- Tee riippuvuuksille haavoittuvuus- ja lisenssiskannaus.
- Älä asenna tuntemattomia strategiapaketteja tai Telegramista jaettuja zip-tiedostoja.
- Älä lisää salaisuuksia GitHubiin, selaimeen tai testiraportteihin.
- Rahasampo pysyy julkisen markkinadatan read-only- ja paper-tutkimusjärjestelmänä.

## 7. Pörssi- ja sääntelyhuomio

Tämä tutkimus ei vahvista pörssien palveluehtoja tai Suomen/EU:n oikeudellista tilannetta. Älä tee pörssivalintaa pelkästään aiemman Binance-väitteen perusteella. Ennen mitään tulevaa yksityistä API-integraatiota on tarkistettava kyseisen palveluntarjoajan ajantasainen EU/ETA-palvelusaatavuus, MiCA/CASP-asema, asiakkaan asuinpaikkakohtaiset rajoitukset ja API-käyttöehdot suoraan virallisista lähteistä.

Nykyisen read-only-julkisen Binance Spot -markkinadatan käyttö ja asiakkaan kaupankäyntitilin kautta tehtävät toimeksiannot ovat eri asioita. Tämä tutkimus ei lisää jälkimmäistä.

## 8. Lähteet

Kaikki alla olevat ovat projektien virallisia GitHub-repositorioita tai dokumentaatioita. Julkaisu- ja commit-tiedot tarkistettiin 16.12.2026.

- Freqtrade repo: https://github.com/freqtrade/freqtrade
- Freqtrade releases: https://github.com/freqtrade/freqtrade/releases
- Freqtrade backtesting: https://www.freqtrade.io/en/stable/backtesting/
- Freqtrade lookahead analysis: https://www.freqtrade.io/en/latest/lookahead-analysis/
- Freqtrade recursive analysis: https://www.freqtrade.io/en/latest/recursive-analysis/
- Hummingbot repo: https://github.com/hummingbot/hummingbot
- Hummingbot docs: https://hummingbot.org/docs/
- NautilusTrader repo: https://github.com/nautechsystems/nautilus_trader
- NautilusTrader releases: https://github.com/nautechsystems/nautilus_trader/releases
- NautilusTrader architecture: https://nautilustrader.io/docs/latest/concepts/overview/
- NautilusTrader backtesting: https://nautilustrader.io/docs/latest/concepts/backtesting/
- Jesse repo: https://github.com/jesse-ai/jesse
- Jesse live trading plugin: https://docs.jesse.trade/docs/livetrade
- Rahasampo PR #58: https://github.com/Tontsa128/-ai-trading-pro/pull/58

## Lopullinen suositus

**Toteuta ensin Freqtrade-tyylinen validointikerros Rahasampoon, Hummingbot-tyylinen read-only order-book -analyysi seuraavaksi ja ota NautilusTraderin tapahtumapohjaisesta mallista arkkitehtuurivaikutteita.** Jesse toimii strategioiden ja tutkimusraporttien vertailukohtana.

Älä tuo yhtäkään ulkoista bottia kokonaisena Rahasampoon. Älä kopioi GPL/LGPL-koodia ilman lisenssiarviota. Älä muuta strategian rajoja, lisää oikeita toimeksiantoja tai väitä strategiaa tuottavaksi tämän tutkimuksen perusteella.

Tämä dokumentti on tekninen tutkimus- ja toteutussuunnitelma. Se ei ole väite siitä, että ulkoiset botit olisi ajettu tai että ehdotetut ominaisuudet olisi jo toteutettu Rahasampoon.


## 9. Jatkoauditointi 16.12.2026 – PR #58:n konkreettiset korjaukset

PR #58:n lähdekoodin jatkotarkastuksessa löytyi kolme toteutustason ongelmaa, joihin tehtiin korjaukset suoraan PR:n kehityshaaraan `feat/canonical-hybrid-shadow-engine`. Muutokset eivät ole `main`-haarassa eivätkä tuotannossa.

1. **Binance REST -bookTickerin aikaleima.** Aiempi toteutus käytti 24h tickerin `closeTime)-arvoa ikään kuin se olisi bid/ask-bookTickerin tapahtuma-aika. REST bookTicker ei palauta omaa tapahtuma-aikaleimaa. Uusi `scripts/market-snapshot.js` erottaa viimeisimmän kaupan ajan, paikallisen snapshotin vastaanottoajan ja pyyntöviiveen. Tuoreus ilmaistaan nimenomaisesti paikallisen REST-vastaanoton perusteella; tämä ei väitä tuntevansa pörssin sisäistä book-update-aikaa. Paper- ja forward-putket käyttävät samaa normalisointia.
2. **Puuttuvien ML-piirteiden käsittely.** `Number(null)` ja `Number("")` tuottavat nollan. Shadow-mallin numeerinen parseri hylkää nyt null-, undefined- ja tyhjät merkkijonot ennen muunnosta. Lisättiin regressiotestit.
3. **Virheellisen OHLC-datan hylkääminen.** `resolveLongExit` tarkistaa nyt myös open/close-sijainnin high-low-alueen sisällä, hinnan positiivisuuden ja kaikkien OHLC-arvojen äärellisyyden. Lisättiin virheellisten kynttilöiden testit molempiin moottorikopioihin.

Lisäksi lisättiin `tests/market-snapshot.test.js` ja kytkettiin se `npm test)-komentoon.

### Validoinnin tila

GitHub Actions -ajot epäonnistuivat ennen runnerin varaamista (`runner_id: 0`, tyhjät vaiheet, lokit puuttuvat). Sama toistui erillisissä minimaalisissa `ubuntu-22.04`- ja `ubuntu-24.04`-runner-probeissa, joissa oli vain yksi `echo`-komento. PR:n testityönkulku siirrettiin lisäksi tuetulle `ubuntu-24.04`-runnerille, mutta myös se epäonnistui ennen ensimmäistä vaihetta. Tämä rajaa ongelman pois vanhentuneesta Ubuntu 22.04 -kuvasta, sovelluksen riippuvuuksista ja testikomennoista. GitHub Actionsin tarkka estoviesti on tarkistettava GitHubin ajonäkymän annotaatiosta tai GitHub Supportin kautta. Riippumaton Vercel-rakennus suoritti kuitenkin koko `npm test` -ketjun ja Pythonin 19 testiä onnistuneesti PR #58:n sovelluskoodin commitilla `a0ac3268abf05c9dc908194120377f137b1bb6f4`.

PR #58:n nykyinen base on `main` commitissa `1a091eddd30599fe51bb8d9477f5fb6c8412f49d`; vertailu osoittaa haaran olevan mainin edellä ilman behind-committeja. PR #47:n päällekkäinen koodi on konsolidoitu PR #58:aan ja sen ainoa uniikki tutkimusdokumentti on lisätty sinne. PR #61:n tämä dokumentti konsolidoidaan samaan kehityshaaraan.

### Päätös

PR #58 pysyy avoimena. Sen sovelluskoodin täydet JavaScript- ja Python-testit ovat läpäisseet Vercelin build-ympäristössä, mutta GitHub Actions runner -ongelma ja tuoreen paper-/forward-datan puute ovat edelleen avoinna. Main-haaraan ei tehdä yhdistämistä ennen kuin runnerin esto on selvitetty tai vastaava jatkuva CI-ratkaisu on hyväksytty, sekä tuore paper-/forward-seuranta on tarkastettu oikealla Binance Spot -datalla.
