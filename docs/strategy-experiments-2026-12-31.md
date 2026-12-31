# Strategiakokeilut 31.12.2026 — kriteerien höllennys

Tausta: tiukka profiili teki 0 kauppaa 170+ paperisyklissä, joten
eteenpäin suuntautuvaa dataa ei syntynyt. Käyttäjä ohjeisti höllentämään
kriteerejä hallitusti ja kokeilemaan vaihtoehtoja, jotta saadaan faktaa.
Paperikauppa vain, ei oikeaa rahaa eikä API-avaimia. Ei demoja: kaikki
luvut ovat oikeasta Binance-historiasta kuluineen.

## Menetelmä

`node scripts/strategy-experiments.js` — 6 symbolia (BTC, ETH, SOL, BNB,
XRP, DOGE), 1h-kynttilät 28.8.–31.12.2026 (2 999 kynttilää/symboli),
4h/1d-vahvistukset, paperioletukset: riski 0,5 %, max altistus 20 %,
kulu 0,10 % + slippage 0,05 % per puoli, oletettu spread 0,10 %,
30 kynttilän aikaraja. Pääoma 1 000 USDT/symboli. Backtest päättää joka
1h-kynttilällä, paperisykli 2 h välein, joten kauppamäärät ovat yläraja.

## Tulokset (koko jakso, 6 symbolia yhteensä)

| Variantti | Kaupat | Win % | Netto USDT | Profit factor | Pahin DD % |
|---|---:|---:|---:|---:|---:|
| strict (nykyinen) | 42 | 40,5 | −22,45 | 0,65 | 1,5 |
| RSI 45–70 | 43 | 39,5 | −25,14 | 0,63 | 1,5 |
| RSI 45–70, ei MACD | 60 | 36,7 | −47,19 | 0,53 | 2,1 |
| RSI 45, ei MACD, vahvistus jompi | 104 | 33,7 | −95,17 | 0,55 | 3,4 |
| RSI 45, ei MACD, vahvistus 4h | 100 | 35,0 | −83,07 | 0,58 | 3,1 |
| RSI 40–72, ei MACD, ADX 12, ei DI, vahv. jompi | 151 | 31,8 | −154,80 | 0,48 | 4,4 |
| RSI 45, ei MACD, vahv. jompi, TP 2,0/SL 1,2 ATR | 122 | 29,5 | −133,10 | 0,42 | 3,8 |
| RSI 45, ei MACD, vahv. jompi, TP 3,0/SL 1,5 ATR | 93 | 28,0 | −99,62 | 0,50 | 3,4 |
| Dippi RSI 35–55, ei MACD, vahv. jompi | 56 | 33,9 | −56,34 | 0,49 | 1,4 |
| Dippi RSI 35–55, ei MACD, vahv. molemmat | 34 | 32,4 | −30,82 | 0,44 | 1,4 |
| **Vain vahvistus jompi (RSI/MACD/ADX ennallaan)** | **72** | **37,5** | **−50,57** | **0,64** | **2,0** |
| RSI 45, ei MACD, ei vahvistusta | 191 | 30,4 | −225,81 | 0,46 | 6,7 |

Jakson jälkimmäisellä puoliskolla (n. marras–joulukuu, laskumarkkina)
kaikki vahvistusta vaativat variantit tekivät 0 kauppaa; vain
vahvistukseton variantti kävi kauppaa (68 kauppaa, −100,10 USDT).

## Rehellinen johtopäätös

**Yksikään variantti ei ollut voitollinen.** Höllentäminen lisäsi
kauppoja mutta myös tappioita; tiukka profiili hävisi vähiten.
Voittoa ei luvata eikä näistä luvuista voi päätellä tulevaa tuottoa.

## Käyttöön otettu kokeilu

Paperikauppias käyttää profiilia `experiment-either-confirmation`:
ainoa muutos on, että korkeamman aikavälin vahvistus riittää jommasta
kummasta (4h tai 1d) molempien sijaan. Peruste: höllennetyistä
varianteista sen profit factor (0,64) oli lähimpänä tiukkaa (0,65) ja
kauppoja syntyi 72 vs 42. RSI-, MACD-, ADX/DI-, volyymi-, spread-,
volatiliteetti- ja tasoportit sekä riskirajat (0,5 % riski, 20 %
positio, 60 % kokonaisaltistus, stop 1,5 ATR, tavoite 2,5 ATR) ovat
ennallaan. Tiukka profiili arvioidaan joka syklissä varjosignaalina
(`strictShadowSignal`), jotta vaihtoehtoja voidaan verrata eteenpäin
kerättävällä datalla aamuraportissa.

Seuraava askel datan perusteella: kun kokeilu on tehnyt riittävästi
kauppoja (tavoite vähintään 20 suljettua), verrataan toteutunutta
tulosta varjosignaaliin ja backtestiin ennen uusia muutoksia.
