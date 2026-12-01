# Plan de dezvoltare a platformei — MACD Options Trading

> **Status:** referință tehnică aprobată (revizia v2 — Sprint 1 & contracte canonice fixate)  
> **Data evaluării:** 1 decembrie 2026  
> **Repository evaluat:** `andeer89-eng/MACD-Options-trading`  
> **Branch:** `main`  
> **Bază de cod inspectată:** HEAD `a945f56a7f91cb3e934ae6101346677d5e9143cd` + audit `Committee` / `Shadow` / `PortfolioRisk`  
> **Domeniu:** Stock Bot, Options Bot, OPRA Forward Recorder, backtesting, AI committee, cross-bot risk, Triple Barrier, accounting și operațiuni

---

## 1. Scop și decizia de arhitectură

Acest document transformă auditul comparativ al celor 20 de proiecte externe într-un plan de dezvoltare aplicabil platformei noastre. Nu este o listă de framework-uri de instalat și nici o propunere de migrare. Este un plan de consolidare a sistemului existent, cu accent pe diferențele funcționale reale dintre Stocks și Options.

### Decizia principală

**Evoluăm infrastructura MACD-Options-trading existentă; nu importăm un al doilea motor de trading, un al doilea orchestrator AI sau un al doilea sistem de risc.**

Proiectul are deja fundații relevante:
- ordine Alpaca trecute prin validare, risk checks, identificator stabil și rezervare persistentă;
- ledger de execuție Firestore cu evenimente hash-chained, verificare și reconciliere;
- account-level lease/fencing și rezervări de risc pentru ordine concurente;
- orchestrare separată pentru ciclurile STOCK și OPTION;
- shadow strategies pentru ambele clase de active, cu snapshot-uri de input și replay determinist;
- Evidence Pack multi-asset, committee și Independent Judge în regim research-only;
- journal pentru decizii și mecanisme de outcome/calibration;
- infrastructură de lifecycle pentru opțiuni, inclusiv evenimente Alpaca de assignment/exercise/expiry;
- backtesting STOCK cu costuri explicite, walk-forward, DSR/PBO și robustness diagnostics;
- Hikyuu ca motor extern, offline, de research STOCK, fără acces la execuție.

Prin urmare, valoarea auditului extern este în principal **validarea unor modele de proiectare și identificarea gap-urilor**, nu reutilizarea codului.

### Principii care nu se negociază

1. **Risk engine-ul determinist are întotdeauna prioritate.** AI poate respinge o idee sau poate reduce bugetul de risc. Nu poate crește riscul, modifica limitele sau ocoli verificările server-side.
2. **Research, Shadow, Paper și Live sunt granițe distincte.** Un rezultat de research sau shadow nu este un ordin și nu acordă drept de execuție.
3. **Stocks și Options păstrează modele separate de pricing, sizing, fill, risk și outcome.** Se pot partaja contracte de orchestration și observabilitate, nu presupuneri financiare.
4. **Același snapshot trebuie să explice decizia.** Committee, Judge, replay și audit trebuie să folosească exact datele care au produs candidatul, identificate prin digest și timestamp.
5. **Fail-closed pentru incertitudine operațională.** Istoric incomplet, quote stale, ledger invalid, timeout ambiguu sau rezultat AI invalid înseamnă fără aprobare pentru risc nou.
6. **Nicio promovare pe baza unui rezultat in-sample sau a câtorva tranzacții.** Orice schimbare de strategie trece prin testare out-of-sample, robustețe, costuri și gate de release.
7. **Nu adăugăm complexitate fără avantaj măsurabil.** Un model nou, agent, provider sau framework trebuie să demonstreze un beneficiu evaluabil și să nu dubleze capabilități existente.

---

## 2. Starea actuală a proiectului — constatări din cod

Tabelul diferențiază implementarea prezentă de funcționalitatea care trebuie demonstrată operațional sau completată. Existența unui modul sau a unui test unitar nu reprezintă, singură, certificare pentru Paper sau Live.

| Domeniu | Ce există în repository | Evaluare |
|---|---|---|
| Order intent și lifecycle | \`orderIntent.ts\` are stări tipizate; \`alpaca.ts\` validează ordinele, cere \`client_order_id\`, caută ordinele deja acceptate și verifică payload-ul la replay | **Implementat; extindere și validare operațională** |
| Execution ledger | \`executionLedger.ts\` păstrează evenimente Firestore append-only, SHA-256 chain, sequence/head, identitate deterministă și verificări | **Implementat** |
| Concurență la nivel de cont | Lease persistent, fencing token și account risk reservations înainte de submit; ordinele manuale și boturile trec prin aceeași limită server-side | **Implementat; necesită rehearsal** |
| Timeout recovery | După răspuns ambiguu, serviciul încearcă să rezolve ordinul după \`client_order_id\`; nu trebuie să repete orbește POST-ul | **Implementat; necesită teste end-to-end și operaționale** |
| Reconciliation worker | Lease/heartbeat, verificare hash-chain, reconciliere cu brokerul și eliberarea rezervărilor numai după confirmarea istoricului de fills și a poziției | **Implementat; extindere pentru cazuri limită** |
| Portfolio risk | Risk engine comun STOCK/OPTION, evaluare server-side, istoric de cont și working orders, limite de drawdown/exposure/collateral | **Implementat; limitele trebuie validate prin Paper rehearsal** |
| Stock shadow | Strategie server-side, input manifest, snapshot imutabil, journal și replay determinist | **Implementat** |
| Option shadow | Strategie server-side V2/V3, date OCC/OPRA, quote gates, risk checks, snapshot și replay; scope-ul automatizat curent este short PUT | **Implementat parțial ca univers de strategii** |
| Evidence Pack | \`multiAssetEvidencePack.ts\` diferențiază STOCK și OPTION, păstrează proveniența și calculează SHA-256 | **Implementat** |
| AI Committee | \`multiAgentCommittee.ts\` definește STRATEGIST/BULL/BEAR/RISK și reguli fail-closed | **Implementat ca nucleu research** |
| Al doilea Committee | \`aiInvestmentCommittee.ts\` definește un contract diferit pentru roluri similare | **Dublură arhitecturală de consolidat** |
| Independent Judge | \`independentJudge.ts\` verifică pack-ul, rolurile, sursele și riscul; are reguli distincte STOCK/OPTION | **Nucleu implementat** |
| Ruta Committee | \`server/routes/committee.ts\` acceptă numai STOCK; respinge explicit OPTION | **Gap funcțional** |
| Gemini Judge | Schema din \`geminiCommitteeAdapter.ts\` cere \`stockReview\`, nu construiește un răspuns complet \`optionReview\` | **Gap funcțional pentru OPTION** |
| SEC research | \`fetchSECFilings\` citește metadata din SEC submissions; ruta Committee transformă filing metadata în facts cu \`value: null\` | **Insuficient pentru Equity Research numeric** |
| Options analytics | \`cboeOptionsEngine.ts\` include Black-Scholes/Greeks, chain analytics, GEX, Max Pain, skew/IV summaries | **Bază existentă; nu este un Volatility Surface & Portfolio Risk Engine complet** |
| Option lifecycle | Ledger pentru OPASN/OPEXC/OPEXP/OPTRD/OPCA/OPCSH, reconciliere și settlement preview pentru cazurile suportate | **Implementat parțial; ajustări și fees rămân limitări** |
| Prediction Journal | Captură manuală/research, journal hash-chained, verificare, metrici multiclass și cohorte STOCK/OPTION | **Nucleu existent; automatizarea outcome-urilor și integrarea completă lipsesc** |
| Bot decision capture | Deciziile shadow STOCK/OPTION sunt capturate separat de forecast-uri probabilistice | **Implementat; trebuie păstrată distincția semantică** |
| STOCK backtest | Cost model versionat, partial exits, manifest, walk-forward, DSR/PBO și Monte Carlo pe trade sequence | **Bază robustă; lipsesc unele verificări și integrarea completă** |
| OPTION backtest | Există date și risc de opțiuni, dar nu un motor istoric complet cu quote/IV replay, fills multi-leg și lifecycle economic | **Gap major** |
| Hikyuu | Research offline STOCK, indicator parity și native rolling walk-forward; feed IEX ajustat, daily; ATR și amount au limitări documentate | **Referință independentă, nu motorul Stock Bot** |
| Release gate | Gate read-only cu nouă domenii; PAPER_RELEASE este blocat până la dovezi operaționale și rehearsal real | **Corect conservator; nu trebuie ocolit** |

### 2.1 Componente existente de păstrat

Acestea sunt infrastructură activă și nu trebuie rescrise doar pentru a semăna cu un repository extern:

- \`server/services/executionLedger.ts\`
- \`server/services/orderIntent.ts\`
- \`server/services/executionReconciliationWorker.ts\`
- \`server/services/tradingOrchestrator.ts\`
- \`src/utils/portfolioRiskEngine.ts\`
- \`server/services/multiAssetEvidencePack.ts\`
- \`server/services/multiAgentCommittee.ts\`
- \`server/services/independentJudge.ts\`
- \`server/services/stockBotShadowStrategy.ts\`
- \`server/services/optionBotShadowStrategyV2.ts\`
- \`server/services/shadowInputManifest.ts\`
- \`server/services/shadowReplaySnapshot.ts\`
- \`server/services/botDecisionCapture.ts\`
- \`server/services/predictionJournal.ts\` și \`predictionJournalFirestore.ts\`
- \`src/utils/backtestEngine.ts\`
- \`src/utils/walkForwardOptimizer.ts\`
- \`src/utils/deflatedSharpeRatio.ts\`
- \`src/utils/probabilityBacktestOverfitting.ts\`
- \`src/utils/tradeSequenceRobustness.ts\`

### 2.2 Gap-uri confirmate cu impact real

**A. Committee-ul avea două contracte paralele și era STOCK-only la rută/Judge.** `multiAssetEvidencePack.ts`, `multiAgentCommittee.ts` și `independentJudge.ts` suportă deja STOCK și OPTION, în timp ce `aiInvestmentCommittee.ts` este nefolosit în rute (păstrând doar `model`, `promptVersion`, `limitations[]`), iar `server/routes/committee.ts` + `geminiCommitteeAdapter.ts` restricționau endpoint-ul și `JUDGE_SCHEMA` la STOCK. Consolidarea și activarea OPTION devin PR-uri dedicate (**Committee Consolidation** + **Committee OPTION P1.5**), fără a aștepta întregul simulator istoric Options.

**B. Lipsa parității verificate între Backtest și Shadow STOCK.** `backtestEngine.ts` folosește motoare distincte (`trullasStrategy` + `tosScansEngine` + filtre proprii), în timp ce `stockBotShadowStrategy.ts` și `stockBotShadowReplay.ts` evaluează prin `evaluateCandidate360Confluence()` + profilul causal ML4T 1D. Este obligatoriu un evaluator pur și determinist (`StockCandidateEvaluation`) care separă stratul pur OHLCV de overlay-ul Market Health reconstruit strict point-in-time.

**C. Lipsa colectării forward OPRA/OCC.** Datele istorice OPRA nu pot fi recuperate retroactiv gratuit. `AlpacaOptionSnapshotItem` (`server/services/alpaca.ts`) conține `bid/ask/sizes/IV/Greeks/feed`, dar nu include `open_interest` (din `AlpacaOptionContractItem`) și `underlyingPrice`. Este urgent un **OPRA Forward Snapshot Recorder** imutabil, batched (≤100 contracte/request), cu distincție strictă `opra` vs `indicative`.

**D. Lipsa agregării Delta și a stresului cross-bot în `portfolioRiskEngine.ts`.** Motorul calculează drawdown, `grossExposureUsd`, `shortPutCollateralUsd` și `maxSingleOptionLossPct`, dar pozițiile Alpaca `/v2/positions` nu includ `delta` și nu agregă expunerea delta-echivalentă STOCK + OPTION pe underlying/sector sau șocul `-10%` cu Gamma.

**E. Datele fundamentale SEC nu sunt încă numerice.** Metadata despre filings confirmă documentele și proveniența, dar `value: null` nu poate susține un DCF, trend al marjelor sau analiză numerică de bilanț. Este necesar SEC XBRL Company Facts, cu reguli stricte point-in-time.

**F. Triple Barrier Outcome Labeling & selection bias pe AI Judge.** `trullasOutcomeEngine.ts` oferă `X1_fixed_v1` (`2R`, 15 bare `1d`, `10 bps`), dar nu garantează automat `-1R` ATR, nu modelează OCC `assignment/exercise`, și nu are worker care să eticheteze **contrafactual** inclusiv candidații respinși de Judge (`REJECT`/`REDUCE`) pentru a elimina bias-ul de selecție.

**G. Dovezile din cod nu înlocuiesc dovezile operaționale.** Gate-ul `PAPER_RELEASE` (`paperProductionReleaseGate.ts`) rămâne blocat până la o repetiție controlată cu credențiale Alpaca Paper, Firestore și reviewer independent.

---

## 3. Arhitectura țintă

Ținta nu este o rețea de agenți autonomi. Este un pipeline controlat, în care cercetarea poate îmbunătăți calitatea deciziei, fără să devină un canal alternativ de execuție.

\`\`\`text
STOCK BOT / OPTIONS BOT
        |
        v
1. Deterministic candidate selection
   - universe / strategy filters
   - data quality / market regime
   - instrument eligibility
        |
        v
2. Immutable, point-in-time Evidence Snapshot
   - exact market data + provider + timestamps
   - OCC/OPRA data for OPTION
   - SEC XBRL facts for STOCK
   - account/risk snapshot + policy version
   - canonical SHA-256 + replay inputs
        |
        v
3. Selective Domain Research (optional)
   - Fundamental / Macro / Quant / Instrument Risk
   - only when asset and evidence justify the call
        |
        v
4. Canonical Committee
   - STRATEGIST / BULL / BEAR / RISK
   - one common contract, isolated prompts
        |
        v
5. Independent Judge + Thesis Review
   - source checks / contradictions / pre-mortem
   - APPROVE / REDUCE / REJECT for research only
        |
        v
6. Shadow Decision Journal + Prediction Journal
   - decisions and probabilistic forecasts remain distinct
   - immutable provenance and later outcome labels
        |
        v
7. Human/operational review and deterministic gates
        |
        v
8. Order Intent -> Portfolio Risk -> Account Reservation
   -> Alpaca adapter -> Execution Ledger -> Reconciliation
\`\`\`

**Regulă de graniță:** etapele 3–6 nu primesc instrumente de plasare, anulare sau modificare a ordinelor. Etapa 8 nu are încredere în aprobarea AI. Înainte de orice ordin, backend-ul recalculează riscul pe snapshot-ul curent al contului, verifică permisiunile și starea brokerului și folosește infrastructura actuală de order intent, reservation și ledger.

### Contractele care trebuie să rămână distincte

| Contract | STOCK | OPTION |
|---|---|---|
| Instrument | Symbol / equity identity | OCC symbol, underlying, CALL/PUT, strike, expiry, multiplier, deliverable |
| Market evidence | Bars, trades/quotes, corporate actions, benchmark | OPRA NBBO, sizes, volume/OI, IV, Greeks, underlying, expiry |
| Fundamental context | SEC XBRL numeric, filings, events | Fundamentalele underlying-ului + evenimente care afectează contractul |
| Sizing | Shares, notional, stop-distance, buying power | Contracts/legs, max loss, collateral, aggregate Greeks, liquidity |
| Fill model | Bid/ask, spread, slippage, fees, participation/impact | Contract NBBO, spread/size, IV, legging risk, multi-leg fill policy |
| Outcome | Total return, benchmark excess, dividends/corporate actions | Contract P&L, legs, IV/Vega, Theta, slippage, expiry/exercise/assignment |
| Risk | Exposure, concentration, drawdown, thesis invalidation | Delta/Gamma/Vega/Theta, max loss, collateral, DTE, assignment, adjusted deliverables |

---

## 4. Roadmap de implementare

Prioritățile sunt ordinea recomandată a investiției și a dependențelor. Un „P0” nu înseamnă să rescriem un modul existent; poate însemna verificare, completarea testelor și închiderea unui release gate.

# P0 — Integritate, control și dovadă operațională

## P0.1 — Închiderea verificării Execution Integrity

**Obiectiv:** demonstrăm că lifecycle-ul actual rămâne sigur în condiții concurente, timeout, restart, partial fill și discrepanțe între broker și ledger.

### Pași

1. Construim o matrice de teste pornind de la toate stările din \`orderIntent.ts\`: create, risk-approved, submission-pending, submitted, unknown, rejected, partially-filled, filled, canceled și expired.
2. Exercităm duplicate submit cu același \`client_order_id\`, inclusiv după timeout, restart de proces și răspuns întârziat al brokerului. Reutilizarea ID-ului cu alt payload trebuie să producă conflict.
3. Simulăm un timeout după ce Alpaca a acceptat ordinul, dar înainte să ajungă răspunsul. Recuperarea trebuie să caute ordinul existent și să nu trimită o a doua comandă.
4. Testăm două ordine concurente din tab-uri diferite și din două procese. Lease-ul persistent, fencing token-ul și reservation trebuie să serializeze riscul la nivel de cont.
5. Testăm partial fills, cancel, replace, fill-uri întârziate și schimbarea ordinii evenimentelor. Ledger-ul trebuie să rămână coerent și replay-ul să reconstruiască aceeași stare.
6. Testăm istoricul incomplet, cursor repetat, paginare plafonată, lipsa unui fill și lipsa unei poziții. Niciun audit parțial nu poate fi afișat drept reconciliere completă.
7. Verificăm manual, în Paper, account identity, cash, positions, open orders, fills și lifecycle history. Orice diferență trebuie să producă incident, nu auto-corectare.
8. Facem audit gap-analysis pentru ordinele combo/multi-leg. Modelul actual de intent pentru o singură comandă nu trebuie confundat cu o tranzacție multi-leg atomică.

### Fișiere și componente de pornire

- \`server/services/orderIntent.ts\`
- \`server/services/alpaca.ts\`
- \`server/services/executionLedger.ts\`
- \`server/services/executionReconciliationWorker.ts\`
- \`server/services/positionReconciliation.ts\`
- \`server/services/tradingOrchestrator.ts\`
- \`server/services/paperProductionReleaseGate.ts\`
- \`server/services/executionLedger.test.ts\`
- \`server/services/executionReconciliationWorker.test.ts\`
- \`docs/PAPER_PRODUCTION_RELEASE_GATE.md\`
- \`docs/OPERATIONS_INCIDENT_RUNBOOK.md\`

### Criterii de acceptare

- Nicio dublare de ordin în toate scenariile de timeout/retry testate.
- O rezervare de risc nu poate fi eliberată înainte de stare terminală, istoric de fills complet și reconcilierea poziției.
- Orice chain/hash mismatch blochează progresul și generează incident critic.
- O lease pierdută fence-uiește worker-ul vechi.
- Lipsa istoricului complet sau a unei cotații necesare produce fail-closed.
- Reconcilierea nu inventează fills, nu modifică poziții și nu repară automat ledger-ul.
- Cazurile operaționale sunt documentate cu evidence digest, run ID, operator și reviewer.

**Nu este obiectivul acestei faze:** să înlocuim ledger-ul sau orchestration-ul existent cu Hummingbot, NautilusTrader ori LEAN.

## P0.2 — Backtest Integrity și prevenirea bias-ului

**Obiectiv:** fiecare rezultat de backtest să fie temporal corect, reproductibil și realist în raport cu execuția.

### Pași

1. Implementăm un set de verificări inspirate conceptual din Freqtrade:
   - **look-ahead analysis:** rerulăm strategia pe prefixe/subseturi ale seriei și comparăm semnalele deja observabile;
   - **recursive analysis:** verificăm dacă indicatorul/semnalul se schimbă material în funcție de lungimea istoricului disponibil;
   - **prefix invariance:** un semnal calculat la timpul T nu poate utiliza date de după T.
2. Adăugăm verificări sistematice pentru timezone, calendar de piață, lumânări incomplete, duplicate, timestamp-uri viitoare și perioade lipsă.
3. Separăm explicit data availability time, event time, filing time și ingestion time. Pentru fundamentale și știri folosim momentul la care informația a devenit publică, nu perioada economică la care se referă.
4. Persistăm pentru fiecare run manifestul complet: dataset digest, provider/feed, adjustment mode, universe, strategy version, config, cost model, simulator version, trade ledger și metrics.
5. Adăugăm un verifier care reconstruiește hash-urile componentelor din datele/configurația/ledger-ul original. Verificarea envelope-ului singură nu dovedește că artefactele originale corespund.
6. Introducem fill assumptions configurabile și teste de sensibilitate la spread, slippage, comisioane, gap, partial fills și participare în volum. Rezultatele trebuie prezentate net de costuri.
7. Comparam ciclul de viață decizional Backtest → Shadow → Paper. Logica de decizie poate fi comună, dar feed-ul, pricing-ul și fill model-ul rămân specifice fiecărui mod.
8. Pentru orice model care selectează parametri, păstrăm toate trial-urile, inclusiv cele nereușite sau nealese. Nu calculăm DSR/PBO pe un subset convenabil.

### Fișiere și componente de pornire

- \`src/utils/backtestEngine.ts\`
- \`src/utils/backtestRunManifest.ts\`
- \`src/utils/walkForwardOptimizer.ts\`
- \`src/utils/deflatedSharpeRatio.ts\`
- \`src/utils/probabilityBacktestOverfitting.ts\`
- \`src/utils/tradeSequenceRobustness.ts\`
- \`docs/backtest-run-manifest.md\`
- \`docs/stock-walk-forward-evaluation.md\`
- \`docs/deflated-sharpe-and-pbo.md\`

### Criterii de acceptare

- Testele prefix-invariance și recursive-analysis detectează regresii introduse intenționat în fixtures.
- Datele necronologice, incomplete sau cu timestamp viitor sunt respinse ori etichetate explicit ca neeligibile.
- Orice metrică poate fi legată de un run manifest și de dataset/config exact.
- Costurile sunt versionate și raportate separat pe fiecare leg de execuție.
- OOS rămâne înghețat: nu participă la selectarea parametrilor.
- O analiză statistică refuză input incomplet, nesincronizat sau fără attestation pentru toate trial-urile.

## P0.3 — Release gate Paper și operare

**Obiectiv:** nu confundăm completitudinea codului cu disponibilitatea de producție.

### Pași

1. Păstrăm cele nouă domenii din \`PAPER_PRODUCTION_RELEASE_GATE.md\`: Safety, Risk, Market Data, Execution, Accounting, Backtesting, Quant Validation, Operations și Paper Release.
2. Transformăm fiecare condiție PARTIAL/BLOCKED într-un test/caz de rehearsal cu evidence concret.
3. Verificăm explicit feed OPRA: entitlement, feed selectat, timestamp, bid/ask, size, quote validity și comportamentul la stale/unavailable.
4. Repetăm cazurile obligatorii din release gate: Paper preflight/account identity; stock order submit/fill; option short put cu OPRA guard; partial fill/cancel; timeout idempotency/recovery; cash/position reconciliation; option lifecycle; kill switch/disarm.
5. Cerem operator și reviewer independenți. Un test CI, un fixture, un screenshot sau un checkbox nu înlocuiește rezultatul Paper.
6. Externăm incidentele critice către un canal operațional cu ownership și confirmare. Runbook-ul actual descrie diagnosticul, dar nu pretinde livrare externă on-call.
7. Menținem Live Trading dezactivat până la o decizie separată de release, după dovezi complete și revizie explicită.

### Criterii de acceptare

- Gate-ul întoarce PASS numai cu evidențe actuale pentru toate cele nouă domenii.
- Niciun rezultat PARTIAL/BLOCKED nu este promovat manual printr-un checkbox.
- Fiecare rehearsal este identificat de account fingerprint, timestamp, evidence digest și reviewer.
- Nu se activează Live Trading în cadrul acestui roadmap.

---

# P1 — Capabilități diferențiatoare STOCK/OPTION

## P1.1 — Options Volatility & Portfolio Risk Engine

**Obiectiv:** trecem de la analiza unui chain/snapshot la analiză coerentă în timp a volatilității și expunerii întregului portofoliu.

### Pași

1. Definim un \`OptionMarketSnapshot\` versionat, cu:
   - OCC symbol și identificator de contract;
   - underlying, CALL/PUT, strike, expiry, multiplier și deliverable;
   - quote provider, feed, timestamp, bid/ask, bid size/ask size;
   - last, volume, open interest, IV, Greeks și underlying price;
   - source digest și status de calitate.
2. Arhivăm snapshot-urile OPRA cu timestamp de piață și timestamp de ingestie. Datele trebuie să fie point-in-time și să poată fi replay-uite. Un chain curent nu trebuie folosit ca substitut pentru un chain istoric.
3. Construim suprafața IV pe expirare și moneyness/delta, cu reguli explicite pentru:
   - filtrarea quote-urilor stale, crossed, fără size sau cu spread neutilizabil;
   - term structure între expirări;
   - skew și smile între strike-uri;
   - interpolare/extrapolare numai în domenii suportate, cu quality flags;
   - lipsa de observații și suprafețe instabile.
4. Comparăm implied volatility cu realized volatility pe ferestre comparabile și cu metodologia documentată. Separăm IV observată de IV calculată prin model.
5. Agregăm Greeks la nivel de contract, leg, strategie, underlying și cont:
   - Delta și dollar delta;
   - Gamma și convexitate;
   - Vega pe unitatea IV documentată;
   - Theta pe zi și convenția de timp;
   - Rho când datele/rata sunt disponibile.
6. Construim scenario/stress engine:
   - mișcări ale underlying-ului;
   - paralel shift și twist ale IV surface;
   - schimbarea skew-ului și term structure;
   - trecerea timpului/DTE;
   - gap la open, spread widening și reducerea lichidității;
   - assignment/early exercise și schimbarea collateral-ului.
7. Separăm Greeks observate de Greeks estimate. Dacă inputul nu permite calcul valid, engine-ul returnează NOT_AVAILABLE/LOW_CONFIDENCE, nu fabrică o valoare.
8. Expunem rapoartele în Options Bot și în Operations Dashboard, dar păstrăm pre-trade enforcement în risk engine-ul determinist.

### Fișiere de pornire

- \`src/utils/cboeOptionsEngine.ts\`
- \`server/services/alpaca.ts\`
- \`server/services/optionQuotePolicy.ts\`
- \`src/utils/portfolioRiskEngine.ts\`
- \`server/services/multiAssetEvidencePack.ts\`
- documentația din \`docs/ALPACA_OPTION_LIFECYCLE.md\`

### Criterii de acceptare

- Surface-ul este reproductibil din snapshot-uri arhivate și respinge quote-uri invalide/stale.
- Agregatele de Greeks pot fi reconstruite din pozițiile și contractele individuale.
- Stress test-urile acoperă riscul de gap, IV, timp, lichiditate și assignment.
- Contractele ajustate/non-standard sunt identificate și nu sunt normalizate cu presupunerea automată de 100 shares.
- Niciun rezultat AI nu poate modifica limitele de max loss, collateral sau portfolio risk.

## P1.2 — Option Backtesting, Fill Simulation și Lifecycle

**Obiectiv:** un backtest Options trebuie să simuleze contractul și strategia, nu doar direcția underlying-ului.

### Pași

1. Definim dataset-ul istoric pentru contracte OCC și snapshot-uri OPRA: quote, size, IV, Greeks, underlying și source timestamps.
2. Implementăm un motor de fill separat de cel STOCK:
   - marketable limit și passive limit;
   - spread și size disponibile;
   - slippage pe contract;
   - comisioane și fee schedules;
   - quote age și marketability;
   - partial fills și cancel/replace;
   - condiții conservative când fill-ul nu poate fi demonstrat.
3. Pentru combo/multi-leg definim politica explicită: fill simultan pe combo dacă feed-ul/contractul suportă evidența necesară; altfel modelăm legging risk, partial fills și expunerea temporară a fiecărui leg. Nu presupunem fill perfect al tuturor leg-urilor doar pentru că prețul teoretic există.
4. Adăugăm OCC lifecycle:
   - expiry;
   - exercise și early exercise;
   - assignment;
   - cash settlement;
   - corporate actions și adjusted deliverables;
   - transferul premium-ului în basis/proceeds pentru livrările standard.
5. Reconstruim FIFO pe contract și underlying, cu reconciliere între ordine, fills, contract lots, shares și cash.
6. Taxăm fiecare leg cu costuri reale sau ipoteze explicite; raportăm gross P&L și net P&L separat.
7. Facem replay din aceleași snapshot-uri și verificăm că backtestul nu solicită date noi în timpul simulării.
8. Păstrăm cazurile OPCA/OPCSH și ajustările non-standard în manual review dacă datele nu permit contabilizare exactă.

### Criterii de acceptare

- P&L-ul contractului nu este înlocuit de randamentul underlying-ului.
- Multi-leg results includ costul și riscul de execuție al fiecărui leg.
- Partial fill, expiry, assignment și cash settlement sunt reproductibile în replay.
- Nicio poziție nu este închisă la zero sau intrinsic value presupus fără dovadă de broker/model.
- Broker cash și positions rămân autoritatea pentru starea Paper; backtestul nu pretinde că simulează exact fills live.

## P1.3 — Performance Attribution și Strategy Scorecard

**Obiectiv:** măsurăm contribuția fiecărei strategii, a fiecărui model și a fiecărei clase de active fără a amesteca predicțiile, deciziile shadow și execuțiile.

### Pași

1. Construim un model comun de identificare:
   - strategy ID/version;
   - model/agent și prompt version;
   - bot, asset class, underlying și contract;
   - market regime și sector;
   - evidence pack/run manifest;
   - decision ID, order intent ID și broker fill IDs când există.
2. Consolidăm sursele existente: \`tradeAttribution\`, \`botDecisionCapture\`, \`predictionJournal\`, execution ledger și backtest manifest.
3. Menținem trei entități diferite:
   - **Bot decision:** ce a propus sau respins strategia shadow; nu este forecast probabilistic.
   - **Prediction:** distribuție probabilistică validă, cu orizont și evidence pack; poate fi calibrată ulterior.
   - **Execution/trade:** ordin, fill, fees, poziție și P&L real; nu se deduce din textul unui agent.
4. Pentru STOCK calculăm:
   - alpha/excess return față de benchmark relevant;
   - hit rate, expectancy, profit factor și drawdown;
   - IC pe orizonturi;
   - randament net de costuri;
   - stabilitate pe regim, sector și perioadă;
   - comparație OOS între versiuni.
5. Pentru OPTION calculăm separat:
   - contract P&L și strategie P&L;
   - P&L raportat la max loss/capital/collateral expus;
   - Vega/IV contribution, Theta decay și Gamma/Delta path;
   - slippage față de NBBO și cost per leg;
   - rezultate pe DTE, delta, spread, moneyness și strategie;
   - expiry, exercise și assignment outcomes.
6. Integram Monte Carlo IID, block bootstrap și permutation existente, iar pentru familii de trial-uri păstrăm DSR/PBO și WFO. Construim și un raport agregat OOS pe folds, cu sample size și intervale de incertitudine.
7. Introducem cohort-size minimum și semnalăm explicit datele insuficiente. Nu extrapolăm un win rate dintr-un eșantion mic.
8. Facem scorecard pentru fiecare model/agent și prompt version. Scorurile sunt rapoarte, nu un allocator automat.
9. Adăugăm outcome labeling worker doar după definirea exactă a regulilor de maturizare pe orizont și asset class. Pentru OPTION, label-ul este contract return și exit method, nu doar direcția underlying-ului.
10. Păstrăm toate experimentele, inclusiv cele care au pierdut sau au fost abandonate, ca să nu subestimăm selecția multiplă.

### Criterii de acceptare

- STOCK și OPTION nu sunt agregate într-un singur scor.
- Outcome-ul OPTION este calculat la nivel de contract/strategie, după fees și fills, nu substituit de underlying.
- Fiecare statistică indică sample size, perioadă, benchmark, cost model și versiunea strategiei.
- Backtest, shadow, paper și live au surse de proveniență distincte.
- Nicio alocare automată de capital nu se bazează doar pe conviction/confidence LLM.

## P1.4 — Fundamental Research: SEC XBRL numeric și point-in-time

**Obiectiv:** transformăm metadata SEC existentă în fundamentale măsurabile și verificabile.

### Pași

1. Adăugăm un adapter SEC Company Facts/XBRL separat de endpoint-ul de submissions.
2. Normalizăm fact-urile într-un contract cu:
   - CIK și ticker mapping;
   - taxonomy/tag;
   - value și unit;
   - start/end/period;
   - form, filed, accepted/acceptance timestamp;
   - accession number, frame/context;
   - document/source URI;
   - provider fetch time și content digest.
3. Selectăm explicit fact-uri relevante: revenue, gross profit/margin inputs, operating income, net income, operating cash flow, capex, cash, debt, shares outstanding, stock-based compensation și diluție, în măsura în care tag-ul și unitatea sunt comparabile.
4. Construim metricile într-un engine determinist. LLM doar explică și contestă rezultatele; nu calculează sau inventează cifre.
5. Aplicăm point-in-time filtering pe \`accepted/filingDate\`, nu pe simpla perioadă de raportare. Restatements trebuie tratate ca versiuni noi, disponibile numai după data publicării.
6. Separăm RAG peste textul filing-urilor de seria numerică XBRL. RAG-ul oferă context și citate; calculele folosesc valori normalizate.
7. Legăm fiecare metrică de accession, document, fact tag și perioadă. Datele lipsă rămân null cu motiv, nu sunt completate de AI.

### Fișiere de pornire

- \`server/services/marketData.ts\`
- \`server/routes/committee.ts\`
- \`server/services/multiAssetEvidencePack.ts\`
- \`server/services/geminiCommitteeAdapter.ts\`

### Criterii de acceptare

- Raportul financiar poate fi reconstruit din fact-urile XBRL și regulile versionate.
- Nu există look-ahead prin filing-uri publicate după momentul deciziei.
- Fact-urile incompatibile ca unitate/perioadă nu sunt agregate.
- Every claim numeric are provenance to source accession/fact.
- AI nu poate transforma metadata de filing în cifre financiare.

---

# P2 — Intelligence Layer și AI Committee matur

## P2.1 — Unificarea contractului AI Committee și completarea traseului OPTION

**Prioritate:** ridicată după P0 integrity și P1 data/Options foundations.

### Decizie

Alegem un contract canonic în jurul \`MultiAssetEvidencePack\`, \`multiAgentCommittee\` și \`independentJudge\`, pentru că acestea au deja legarea la SHA-256, referințe de sursă, reguli fail-closed și diferențiere STOCK/OPTION.

\`aiInvestmentCommittee.ts\` trebuie:
- fie migrat ca adaptor/UI către contractul canonic;
- fie retras după ce toate call-site-urile și testele au fost migrate.

Nu păstrăm două scheme paralele care descriu aceiași patru agenți cu câmpuri și stări diferite.

### Pași

1. Inventariem toate utilizările celor două servicii, contractele UI/API și testele.
2. Definim schema unică pentru role assessment, committee result, Judge result și evidence refs.
3. Păstrăm doar un set de stări: INCOMPLETE/BLOCKED/VETO/ADVANCE_TO_JUDGE și APPROVE/REDUCE/REJECT, cu semnificație documentată.
4. Extindem ruta research astfel încât OPTION să folosească exact contractul OCC și OPRA snapshot din shadow, nu să facă o colectare nouă după decizie.
5. Actualizăm Gemini \`JUDGE_SCHEMA\` cu ramuri distincte:
   - STOCK: thesis invalidation + fundamentals review;
   - OPTION: OCC identity, expiry, strike, spread, liquidity, IV/Greeks și assignment/exercise review.
6. Adăugăm teste contractuale pentru toate rolurile și ambele asset classes, inclusiv schema mismatch, stale quote, wrong pack hash, source index invalid și judge risk peste plafon.
7. Conectăm analiza doar după filtrarea deterministă a candidaților, în Shadow Mode. Committee manual rămâne instrument de research; nu pornește automat pentru fiecare simbol din scanner.
8. Înregistrăm model, prompt version, provider, durată, token count, cost și upstream error.

### Criterii de acceptare

- O singură schemă de date și un singur contract de orchestrare.
- Stock route funcționează fără regresii.
- Option route trece testele contractuale și validează toate câmpurile OCC/OPRA.
- Committee/Judge reutilizează același Evidence Pack al deciziei shadow.
- Orice rezultat incomplet, invalid sau nelegat de pack respinge aprobarea.
- \`executionEligible\` rămâne false; niciun tool de ordine nu este expus AI-ului.

## P2.2 — Resource Governance: budget, timeout, concurrency și cache

**Obiectiv:** apelurile AI au consum și latență previzibile, fără a slăbi fail-closed.

### Reguli recomandate

| Control | Politică inițială |
|---|---|
| Roluri de bază | Maximum 4 evaluări: STRATEGIST, BULL, BEAR, RISK |
| Judge | Maximum 1 evaluare după un Committee complet |
| Domain specialists | Numai când sunt justificați; plafon separat și configurabil |
| Timeout per agent | Timeout explicit și limitat |
| Timeout total | Deadline pentru întregul ciclu, inclusiv Judge |
| Concurență | Semaphore comun pentru toate analizele AI ale botului/serviciului |
| Retry | Limitat la erori tranzitorii; fără retry pe output invalid semantic |
| Cache key | \`packSha256 + model + promptVersion + agentRole + schemaVersion\` |
| Invalidare | Pack, model, prompt sau schema schimbate = cache nou |
| Audit | Model/provider, prompt/schema version, elapsed time, token usage, estimated cost, outcome/error |

### Pași

1. Definim timeout-uri per agent și deadline total. La timeout, rezultatul devine INCOMPLETE/VETO.
2. Adăugăm concurrency limiter partajat la nivel de serviciu, nu doar în fiecare request.
3. Limităm output size și numărul surselor/citațiilor.
4. Introducem cache numai pentru conținut legat criptografic de același Evidence Pack.
5. Nu reutilizăm output pe quote-uri OPRA mai vechi sau pe un snapshot diferit.
6. Facem un usage ledger pentru token/cost și rate limit alerts.
7. Oprirea/anularea request-ului nu trebuie să lase o aprobare parțială.

### Criterii de acceptare

- Niciun ciclu nu poate depăși bugetul/deadline-ul configurat.
- Concurența este limitată la nivel global al serviciului.
- Cache-ul nu servește evaluări pentru alt pack/model/prompt/schema.
- Un timeout, retry exhaustion sau provider error produce fail-closed.

## P2.3 — Domain Specialists selectivi

Păstrăm rolurile STRATEGIST/BULL/BEAR/RISK ca structură a dezbaterii. Specialiștii adaugă expertiză de domeniu; nu înlocuiesc comitetul și nu pornesc pentru fiecare simbol.

| Specialist | Când îl chemăm | STOCK | OPTION |
|---|---|---|---|
| Fundamental Research | Există o teză de companie, evaluare sau deteriorare financiară de analizat | SEC XBRL, venituri, marje, cash flow, diluție, debt, evaluare | Fundamentalele underlying-ului, earnings/event risk |
| Macro Research | Macro/sector/regime schimbă material setup-ul | dobânzi, credit, VIX, sector, regim | volatility regime, rate/event shock, term structure |
| Quant Research | Candidatul cere validare cantitativă suplimentară | momentum/trend, volatilitate, factor robustness, benchmark | IV, skew, Greeks, probability/payoff, scenario analysis |
| Instrument Risk | Instrumentul/poziția are riscuri speciale | drawdown, concentrare, lichiditate, invalidare | spread, OI, volume, DTE, max loss, assignment, collateral |

### Pași

1. Definim un router determinist care alege specialiștii în funcție de asset class și de lipsurile/riscurile Evidence Pack-ului.
2. Fiecare specialist primește același snapshot imutabil și numai propriile instrucțiuni/tool-uri de research.
3. Rezultatul specialistului este un report structurat cu surse, măsuri, limite, întrebări nerezolvate și timestamp.
4. Committee-ul poate cita report-ul numai dacă digest-ul și sursele se potrivesc cu pack-ul.
5. Măsurăm costul și valoarea marginală a fiecărui specialist în raport cu apelurile de bază.

## P2.4 — Thesis Review: adversarial challenge și pre-mortem

Acesta este un pas separat de încă un agent care repetă Bull sau Bear.

Pentru fiecare candidat, adăugăm un obiect versionat cu:

\`\`\`json
{
  "thesis": "...",
  "supportingEvidence": [],
  "contradictingEvidence": [],
  "consensusDifference": [],
  "invalidationTriggers": [],
  "earlyWarningIndicators": [],
  "preMortemScenarios": [],
  "unresolvedQuestions": []
}
\`\`\`

Metode:
1. **Devil's advocate:** construim cel mai puternic argument contra tezei, folosind aceleași dovezi.
2. **Pre-mortem:** presupunem că investiția a eșuat după un interval definit și identificăm mecanismele posibile ale eșecului.
3. **Variant perception:** identificăm ce pare deja reflectat în consens/preț și ce diferență reală susține teza noastră.

Stock invalidation: marje, cash flow, diluție, pierdere client, deteriorarea bilanțului sau a catalizatorului.
Option invalidation: teza pe underlying, IV, spread, lichiditate, DTE, max loss, assignment și deliverable.

Criteriul de acceptare este ca fiecare invalidation trigger să poată deveni indicator urmărit sau motiv explicit de review. Un pre-mortem nu este un fapt și nu trebuie introdus automat ca „lecție” în model.

## P2.5 — Evidence Store și citări la nivel de afirmație

1. Fiecare claim din raport are \`claimId\`, text, sursă, source record, timestamp și pack digest.
2. Păstrăm provider, URI/document, fetch time, publication time, hash și tipul de sursă.
3. Salvăm report-urile specialiștilor/agenților ca evidence records versionate.
4. Un agent următor citește referința deja salvată, fără refetch sau reinterpretare automată.
5. Dacă sursa nu mai este disponibilă, raportul istoric păstrează snapshot-ul/identificatorul și indică limita de verificare.
6. Pentru data-dependent workflows, Evidence Pack-ul trebuie să provină din exact snapshot-ul shadow care a produs candidatul, nu dintr-un nou Yahoo/OPRA call ulterior.

## P2.6 — Sentiment, event intelligence și Financial RAG

**Obiectiv:** adăugăm context fundamental/news ca input suplimentar, nu ca generator direct de ordine.

### Pași

1. Construim event calendar cu earnings, SEC filings, corporate actions și evenimente relevante instrumentului.
2. Pentru știri, stocăm publication timestamp, ingestion timestamp, publisher, URL, text digest și ticker mapping.
3. Separăm:
   - sentiment (ton/interpretare);
   - event classification (earnings, guidance, litigation, FDA, M&A etc.);
   - directional forecast (care necesită model separat și validare OOS).
4. RAG peste filings/rapoarte trebuie să citeze pasaje/documente și să distingă afirmația companiei de interpretarea modelului.
5. Orice conținut extern este input neîncredibil: nu poate modifica system prompt, tool permissions, risk limits sau instrucțiuni de execuție.
6. Testăm latency, coverage, duplicate news, timestamp errors, entity resolution și prompt injection.
7. Măsurăm valoarea incrementală față de strategia fără news: ablation study pe OOS, după costuri și separat pe Stocks/Options.

Nu se recomandă instalarea directă a vechiului FinGPT Forecaster doar pentru că este un model financiar public. Se reutilizează conceptul și metodologia de evaluare, nu presupunerea că un model pretrained vechi produce alpha.

---

# P3 — Research avansat și capital allocation

## P3.1 — Strategy Pods / compartimentarea strategiilor

Organizăm strategiile în unități de cercetare și atribuție:
- momentum/trend;
- breakout;
- mean reversion;
- event-driven;
- options income;
- options directional/volatility (numai după completarea motorului Options).

Fiecare pod are strategie/version, univers, reguli deterministe de selecție, limită de risc, raport de performanță și contribuție la portofoliul consolidat.

Nu introducem capital allocator AI. Alocarea rămâne deterministă și limitată de portfolio risk engine.

## P3.2 — Dynamic Allocation numai după validare

1. Definim criterii de eligibilitate: număr minim de trade-uri, OOS folds, stabilitate pe regimuri, profitabilitate netă, DSR/PBO, drawdown și capacity.
2. Verificăm independența relativă a observațiilor și dependența între strategii.
3. Începem cu recomandări de alocare în Shadow, fără schimbări de capital.
4. Comparăm allocation policy cu un benchmark static și o politică de risc egal.
5. Orice schimbare de capital trebuie să aibă bounds deterministe și aprobare operațională.
6. Suspendăm automat doar prin reguli deterministe explicite; LLM nu poate crește alocarea printr-un scor de convingere.

## P3.3 — Reinforcement Learning, numai ca cercetare izolată

FinRL-X, TensorTrade și ElegantRL rămân surse de concepte și referințe pentru experimente. Nu devin dependențe de producție.

Un experiment RL este acceptat doar dacă:
- are ipoteză economică falsificabilă;
- environment-ul reproduce market data, fees, spread, slippage și constraints;
- reward-ul este risk-adjusted și nu recompensează doar turnover sau profit brut;
- training/validation/OOS sunt cronologice și fără leakage;
- există benchmark simplu și ablation;
- rezultatul este stabil sub cost stress și regimuri diferite;
- nu există acces la broker/order routing în procesul de training.

---

## 5. Prioritizarea aprobată, contractele tehnice obligatorii și ordinea PR-urilor

### 5.1 Ordinea de execuție aprobată

| Ordine | Inițiativă | Prioritate | Scop principal |
|---:|---|---|---|
| 1 | **Actualizare Roadmap (`docs/PLATFORM_DEVELOPMENT_ROADMAP.md`)** | P0 | Fixarea priorităților, contractelor de date, fișierelor afectate și criteriilor de acceptare |
| 2 | **OPRA Forward Snapshot Recorder** | P0.3 (Urgent) | Colectare forward imutabilă (3×/zi NY, batch ≤100) cu proveniență `opra`/`indicative`, `openInterest`, `underlyingPrice` și SHA-256 |
| 3 | **Backtest–Shadow Parity Gate** *(în paralel cu OPRA)* | P0.2 (Critic) | Evaluator comun pur OHLCV `StockCandidateEvaluation` + regim macro strict point-in-time |
| 4 | **Committee Consolidation** | P1-prep | Păstrarea `model`, `promptVersion`, `limitations[]` în `multiAgentCommittee.ts` și eliminarea `aiInvestmentCommittee.ts` |
| 5 | **Cross-Bot Portfolio Risk** | P0.5 | Expunere delta semnată STOCK + OPTION pe underlying și sector, fallback conservator `±1.0`, stres `-10%` cu Gamma |
| 6 | **Committee OPTION** | P1.5 | Deblocare `assetClass: 'OPTION'` în `committee.ts` și ramură `optionReview` în `geminiCommitteeAdapter.ts` |
| 7 | **Paper Rehearsal & Execution Integrity** | P0.1 / P0.4 | Cele 8 scenarii Paper Rehearsal și promovarea gate-ului după disponibilitatea credențialelor și infrastructurii |
| 8 | **Options Volatility Surface & Backtester / Triple Barrier Labeller** | P1 | Suprafață IV din snapshot-urile arhivate, simulator multi-leg/lifecycle, outcome contrafactual pentru Judge + `-1R` ATR |
| 9 | **SEC XBRL numeric, Domain Specialists selectivi & Thesis Review** | P1 / P2 | Triage determinist → Committee (top 1–3 candidați) → Judge; specialiști condiționați și RAG verificabil |
| 10 | **ML regulat (Logistic Regression → Walk-Forward → LightGBM) & RL izolat** | P3 | Baseline calibrat pe regimuri și testare de staționaritate; RL doar ca experiment offline |

---

### 5.2 Contracte de date canonice (Specificații obligatorii)

#### A. `CanonicalOpraSnapshot` (OPRA Forward Snapshot Recorder)
- **Reguli obligatorii:**
  1. Distincție explicită `feed: 'opra' | 'indicative'` pe fiecare batch și contract; `calibrationEligible = (feed === 'opra')`. Datele `indicative` sunt excluse din calibrarea spread-ului și lichidității OPRA.
  2. Filtrare inițială pe univers: **DTE `3–60`** și **moneyness `±20–25%`** față de `underlyingPrice` (pentru `PUT` și `CALL`), colectate în batch-uri de **max 100 contracte/request** către Alpaca `/v1beta1/options/snapshots`.
  3. Combinare obligatorie cu proveniență separată: quote (`bidPrice`, `askPrice`, `bidSize`, `askSize`, `quoteTimestamp`, `quoteAgeMs`, `spreadPercent`), analytics (`impliedVolatility`, `delta`, `gamma`, `theta`, `vega`), contract metadata (`openInterest`, `closePrice`, `expirationDate`, `strikePrice`, `optionType`, `contractTimestamp`) și spot (`underlyingPrice`, `underlyingSource`, `underlyingTimestamp`).
  4. Persistență imuabilă cu `canonicalSha256`, `duplicateOfDigest` / deduplicare idempotentă, `sessionSlot: 'OPEN' | 'MIDDAY' | 'CLOSE'` (ora New York) și `dataQualityStatus: 'OK' | 'PARTIAL' | 'INDICATIVE_ONLY' | 'STALE_OR_INCOMPLETE'`.
- **Schema TS țintă:** `server/services/opraSnapshotRecorder.ts` (`OpraUniverseSessionRecord`, `CanonicalOpraContractSnapshot`).

#### B. `StockCandidateEvaluation` (Backtest ↔ Shadow Parity Gate)
- **Reguli obligatorii:**
  1. Separare strictă între **stratul pur OHLCV** (determinist din bare daily închise `<= T`) și **overlay-ul Market Health** (reconstruit strict din date istorice point-in-time `date <= T`, fără feed-uri live sau viitoare).
  2. Evaluatorul comun produce exact aceleași câmpuri pentru același prefix de lumânări în Backtest și Shadow: `direction`, `activeSetups`, `confluence360` (`overallScore`, `overallGrade`, `confidenceTier`), `ml4tProfile` (`evaluatedBarDate`, `ml4tScore`, `alignedCount`, `totalEvaluated`, `edgeDeltaPts` cu lag cauzal `.shift(1)`), `macroRegimePointInTime` și `decisionReasons` (acceptare/respingere).
  3. Comparăm evaluările și eligibilitatea semnalului, nu fill-urile (fill models rămân separate).
- **Schema TS țintă:** `src/utils/stockCandidateEvaluation.ts` (`StockCandidateEvaluation`, `PointInTimeMacroRegime`).

#### C. `CrossBotConcentrationReport` (Cross-Bot Portfolio Risk Guard)
- **Reguli obligatorii:**
  1. Agregare semnată pe underlying și sector: `Delta Exposure USD = Q × Δ × M × S` (`M = 100` pentru opțiuni standard, `M = 1` pentru equity; `Q` cu semnul poziției).
  2. **Fallback conservator (zero-delta interzis pentru opțiuni fără Greeks):** dacă `delta` lipsește, este `null`/`NaN` sau quote-ul este stale, se aplică magnitudine **`1.0`** cu semnul expunerii economice a poziției și tipului de contract: `long call = +1`, `short call = -1`, `long put = -1`, `short put = +1`. Orice fallback activează flag-ul `deltaFallbackUsed: true`.
  3. **Scenariu de stres `-10%` pe underlying (cu efect Gamma):** `Δ_stress = clamp(Δ + Γ × (-0.10 × S))` (în limitele `[0, 1]` pentru call și `[-1, 0]` pentru put, păstrând ±1.0 dacă s-a aplicat fallback) și estimare `stressPnlUsd = Q × M × (Δ × dS + 0.5 × Γ × dS²)` cu `dS = -0.10 × S`.
  4. `shortPutCollateralUsd` și `maxSingleOptionLossPct` rămân controale independente obligatorii, nu sunt înlocuite de delta agregată.
- **Schema TS țintă:** extindere `PortfolioRiskPosition` & `PortfolioRiskReport` în `src/utils/portfolioRiskEngine.ts`.

#### D. `TripleBarrierOutcomeLabel` & `CounterfactualJudgeRecord` (P1)
- **Reguli obligatorii:**
  1. Păstrare strict separată în jurnal și scorecard a celor trei entități:
     - **Probabilitatea & calibrarea predicției** (`predictionJournal.ts`: Brier/log-loss);
     - **Verdictul Committee/Judge** (`APPROVE` / `REDUCE` / `REJECT` + `riskMultiplier`);
     - **Outcome-ul contrafactual al candidatului** (`TripleBarrierOutcomeLabel`: TP `2R`, stop garantat `-1R` normalizat pe ATR, time-stop `15` bare daily, cost `10 bps` + pentru OPTION lifecycle OCC `EXPIRY / ASSIGNMENT / EXERCISE`), calculat **inclusiv când Judge-ul a respins ideea (`REJECT`)** pentru a măsura valoarea incrementală reală a AI fără selection bias.

---

### 5.3 Harta fișierelor, ordinea PR-urilor și Definition of Done (DoD)

| PR | Inițiativă | Fișiere modificate / create | Definition of Done (DoD) |
|---|---|---|---|
| **PR 1** | Roadmap v2 | `docs/PLATFORM_DEVELOPMENT_ROADMAP.md` | Ordinea aprobată, cele 4 condiții tehnice, contractele TS/JSON, harta de fișiere, ordinea PR-urilor și DoD documentate integral. |
| **PR 2** | OPRA Forward Snapshot Recorder *(paralel cu PR 3)* | `server/services/opraSnapshotRecorder.ts`, `server/routes/opraSnapshots.ts`, `server.ts`, `server/services/opraSnapshotRecorder.test.ts` | Univers inițial 15 underlyings (extensibil 25), 3 sesiuni NY (`OPEN/MIDDAY/CLOSE`), filtru DTE 3–60 & moneyness ±20–25%, batch ≤100, merge `openInterest` + `underlyingPrice` cu proveniență distinctă, flag `opra`/`indicative` (date indicative excluse din calibrare), SHA-256 + deduplicare + stocare imuabilă. Teste unitare & rută verzi. |
| **PR 3** | Backtest ↔ Shadow Parity Gate *(paralel cu PR 2)* | `src/utils/stockCandidateEvaluation.ts`, `server/services/stockBotShadowStrategy.ts`, `server/services/stockBotShadowReplay.ts`, `src/utils/backtestEngine.ts`, `src/utils/stockCandidateEvaluation.test.ts` | Evaluator pur `evaluateStockCandidatePointInTime` apelat de Backtest și Shadow; separare OHLCV pur vs `MarketHealth` reconstruit point-in-time; test de paritate determinist care verifică egalitatea exactă pe prefix istoric fără look-ahead. |
| **PR 4** | Committee Consolidation | `server/services/multiAgentCommittee.ts`, `server/services/geminiCommitteeAdapter.ts`, `server/routes/committee.ts`, `server/services/multiAgentCommittee.test.ts`, `server/services/aiInvestmentCommittee.test.ts` *(migrat)*, ștergere `server/services/aiInvestmentCommittee.ts` | `model`, `promptVersion` și `limitations[]` migrate în contractul canonic `CommitteeResult`; un singur orchestrator în repository; toate testele actualizate și trecute. |
| **PR 5** | Cross-Bot Portfolio Risk | `src/utils/portfolioRiskEngine.ts`, `src/utils/portfolioRiskEngine.test.ts` | Agregare delta semnată STOCK + OPTION pe underlying și sector; fallback conservator `±1.0` la delta lipsă/stale (cu `deltaFallbackUsed`); stres `-10%` pe underlying cu Gamma; plafon concentrație cross-bot; păstrarea controalelor separate de colateral/max-loss. |
| **PR 6** | Committee OPTION (P1.5) | `server/routes/committee.ts`, `server/services/geminiCommitteeAdapter.ts`, `server/routes/committee.test.ts`, `src/components/ResearchCommitteePanel.tsx` *(după caz)* | `POST /api/research/committee` acceptă `assetClass: 'OPTION'` + simbol OCC, validează `OptionEvidenceInput` din snapshot/contract real și întoarce `optionReview` structurat verificat de `independentJudge.ts`; `executionEligible` rămâne `false`. |
| **PR 7** | Paper Rehearsal & Gate | `docs/PAPER_PRODUCTION_RELEASE_GATE.md`, `server/services/paperProductionReleaseGate.ts` | După configurarea credențialelor Alpaca Paper & Firestore, execuția celor 8 scenarii operaționale cu evidence digest, operator și reviewer independent. |

### Dependențe
- Option Backtesting depinde de snapshot-urile arhivate de **OPRA Forward Snapshot Recorder** (PR 2) cu `feed === 'opra'`.
- Option Portfolio Risk complet depinde de fluxul de Greeks și de agregarea delta + stress din **Cross-Bot Portfolio Risk** (PR 5).
- **Committee OPTION** (PR 6) depinde de consolidarea contractului canonic (PR 4) și reutilizează `multiAssetEvidencePack.ts` + `independentJudge.ts`.
- **Paper Release** depinde exclusiv de dovezi operaționale reale (PR 7), nu de finalizarea funcționalităților UI.

---

## 6. Ideile externe și decizia de reutilizare

Criteriul este „preluăm metoda și o implementăm în arhitectura proprie”, nu „importăm repository-ul”.

| Repository auditat | Ideea de valoare | Decizie pentru platformă |
|---|---|---|
| TauricResearch/TradingAgents | Domain specialists, thesis review, evidence store, cost governance | Preluăm conceptele în Committee-ul existent |
| virattt/ai-hedge-fund | Immutable ledger, replay, reconciliation, scorecard, execution preview | Verificăm/întărim ledger-ul existent; unificăm lifecycle-ul |
| HKUDS/AI-Trader | Signal journal, outcomes, A/B tests, worker separation | Extindem observabilitatea și attribution; ignorăm parserul euristic |
| AI4Finance/FinRobot | Deterministic calculations, AI audit, typed workflows, volatility workflow | Prioritate pentru validarea numerică și Options research |
| AI4Finance/FinGPT | Sentiment, RAG, event context | Serviciu separat, validat incremental; fără model vechi ca predictor principal |
| AI4Finance/FinRL și FinRL-X | Select → allocate → time → risk overlay, target weights | Concept pentru research STOCK; nu folosim vector de weights pentru Options |
| TensorTrade | Risk-adjusted reward, walk-forward, cost sensitivity | Aplicăm metodele în evaluarea noastră |
| ElegantRL | DRL algorithms/checkpointing | Numai experimente offline cu ipoteză justificată |
| Freqtrade | Look-ahead/recursive analysis, strategy protections, tag attribution | Implementăm teste proprii echivalente; nu copiem cod GPL |
| NautilusTrader | Event-driven state, replay, instrument model, matching/fill engine | Referință tehnică majoră pentru viitorul simulator |
| Hummingbot | Order tracking, late fills, cancel/replace, lost-order handling | Comparăm cu order lifecycle-ul nostru; completăm doar gap-urile |
| Jesse | Monte Carlo și robustness | Utilizăm ideile; avem deja trade-sequence bootstrap STOCK |
| CCXT | Adapter normalization, retries/rate limits, decimal precision | Referință de proiectare; nu adăugăm provider crypto fără nevoie |
| yfinance | Fallback OHLCV/fundamentale pentru research | Niciodată sursă autoritativă de execuție sau OPRA |
| AKShare | Data adapter/catalog/calendar/integrity | Util pentru piețe suplimentare, nu prioritate pentru universul US |
| Alpaca MCP Server | Permissioned toolsets, idempotency, timeout handling, trust boundary | Audităm wrapper-ul nostru; nu oferim broker tools direct LLM-ului |
| QuantConnect LEAN | Options lifecycle, fill models, combo orders, calendars | Etalon conceptual major pentru simulatorul nostru |
| VeighNa/OptionMaster | IV surface, Greeks aggregate, delta hedge, stress testing | Referință pentru P1 Options Engine |
| Backtrader | Broker simulation și analyzers clasice | Concept only; nu integrăm cod GPL-3.0 |
| VectorBT | Vectorized parameter research | Numai dacă există justificare/licență comercială separată |
| FinRL / alte RL frameworks | DRL și experiment design | Fără import în runtime; research offline și separat |

### Licențe și reutilizare

Înainte de orice copiere de cod/dependență verificăm versiunea exactă, fișierul LICENSE, dependențele tranzitive și modelul de distribuție. În special:
- GPL-3.0 (Freqtrade și Backtrader în audit) nu se copiază în produs fără analiză juridică;
- Commons Clause din distribuția VectorBT identificată în audit restricționează utilizarea comercială descrisă; nu o folosim în produs fără licență comercială/clarificare;
- LGPL-3.0 (NautilusTrader) necesită analiză juridică și arhitecturală înainte de integrare;
- licența permisivă nu este motiv suficient pentru a importa un framework care dublează platforma.

Roadmap-ul recomandă reutilizarea ideilor, interfețelor și metodelor de testare. Nu presupune import direct de cod din aceste proiecte.

---

## 7. Ce nu construim

Următoarele sunt anti-obiective explicite pentru a proteja simplitatea și siguranța arhitecturii:

- Nu migrăm întreaga platformă la LEAN, NautilusTrader, Hummingbot, Freqtrade, Jesse sau alt framework.
- Nu creăm al doilea broker orchestration engine și nici un al doilea ledger.
- Nu permitem AI-ului să trimită, modifice, anuleze sau închidă ordine.
- Nu lăsăm AI să crească riscul, să schimbe limite sau să suprascrie \`portfolioRiskEngine\`.
- Nu rulăm agenți AI pentru toate simbolurile înainte de filtrele deterministe.
- Nu chemăm LLM în fiecare scan/ciclu de piață.
- Nu folosim Yahoo/scraping/chain exploratoriu ca sursă de adevăr pentru execution, fills sau backtest instituțional Options.
- Nu presupunem că un chain curent poate reconstrui o opțiune istorică.
- Nu folosim randamentul underlying-ului ca rezultat al unei tranzacții Options.
- Nu folosim score/confidence LLM drept probabilitate calibrată sau capital allocation.
- Nu introducem RL doar pentru că framework-ul există.
- Nu promovăm o strategie doar pe baza unui Sharpe in-sample, win rate mic eșantionat sau a câtorva simulări favorabile.
- Nu tratăm o recomandare AI ori un pre-mortem ca fapt verificat fără outcome evidence.
- Nu normalizăm automat contractele ajustate la multiplier standard sau deliverable generic.

---

## 8. Indicatori de succes

Indicatorii sunt măsuri de control, nu promisiuni de performanță.

### Integritate operațională

- Duplicate broker orders atribuibile retry-urilor: **0** în setul de teste și rehearsal.
- Unrecognized/ambiguous submission fără recovery record: **0**.
- Ledger chain verification: valid pentru toate înregistrările certificate.
- Broker-vs-ledger discrepancy: 100% identificată; nicio auto-corecție fără evidence.
- Snapshot incomplet/stale: 100% respins pentru risk nou.
- Reconciliation failure critic: alertă persistentă și bot disarmed conform procedurii.

### Calitatea research-ului

- Fiecare run are manifest, date provenance, config, cost model și strategy version.
- Fiecare OOS fold este înghețat și nu participă la selecția parametrilor.
- DSR/PBO primesc biblioteca completă de trial-uri și date sincronizate.
- Raportul de robustețe indică sample size, seed, metodă și limitări.
- Nicio comparație STOCK/OPTION nu combină P&L-uri incompatibile.

### Options

- Quote freshness, feed, NBBO și sizes vizibile în fiecare evaluare eligibilă.
- Greeks agregate reproductibile din contracte/legs individuale.
- Stress report pentru spot, IV, skew, time, spread și assignment.
- Option backtest P&L net de fees/spread/slippage și lifecycle.
- Contracte adjusted/non-standard sunt urmărite ca excepții explicite.

### AI și cost

- Orice output este legat de pack SHA, model și prompt version.
- Citation/schema errors și timeout-urile nu se transformă în APPROVE.
- Token usage/cost/latency vizibile per run și per rol.
- Cache invalidat la orice schimbare a snapshot-ului sau versiunii.
- Specialistul este păstrat numai dacă aduce îmbunătățire OOS măsurabilă.

---

## 9. Teste, rollout și guvernanță

### Pentru fiecare inițiativă

Fiecare PR trebuie să includă:
1. problemă și gap confirmat;
2. contract/schema afectată;
3. fișiere/modulul sursă de adevăr;
4. teste unitare și integrare;
5. fixture adversarial pentru fail-closed;
6. migrare/persistență dacă este cazul;
7. documentație și limitări;
8. dovadă că nu a fost introdus acces AI la execution;
9. impact asupra STOCK și OPTION separat;
10. rezultat de CI și, unde e necesar, Paper evidence.

### Ordinea mediilor

\`\`\`text
Unit / Contract Tests
       |
       v
Integration Tests + Emulator
       |
       v
Historical Replay / Backtest
       |
       v
Shadow Mode (read-only)
       |
       v
Authorized Paper Rehearsal
       |
       v
Independent Release Review
       |
       v
Separate decision for any Live capability
\`\`\`

Niciun pas nu este sărit pe baza unui rezultat LLM sau a existenței unei funcții.

### Release gates

- **Research release:** date provenance și replay verificabile; nu implică ordine.
- **Shadow release:** ambele boturi sunt read-only; snapshot-ul și decision journal sunt complete.
- **Paper release:** toate cele nouă domenii din release gate sunt PASS și există rehearsal account-bound, cu reviewer independent.
- **Live release:** în afara acestui plan; necesită un proiect separat, evaluare legală/operatională, autorizare explicită și gate-uri suplimentare.

---

## 10. Documentație internă de referință

Înainte de implementare, fiecare contributor trebuie să consulte documentele deja existente relevante. Roadmap-ul nu înlocuiește specificațiile de domeniu.

### Safety, risk și execution
- \`docs/PORTFOLIO_RISK_CONTROLS.md\`
- \`docs/production-trading-control.md\`
- \`docs/server-side-trading-orchestration.md\`
- \`docs/PAPER_PRODUCTION_RELEASE_GATE.md\`
- \`docs/OPERATIONS_INCIDENT_RUNBOOK.md\`
- \`docs/ALPACA_AUTH_SETUP.md\`

### AI, Evidence și prediction
- \`docs/multi-agent-investment-committee.md\`
- \`docs/multi-asset-ai-committee.md\`
- \`docs/multi-asset-ai-evidence-pack.md\`
- \`docs/independent-investment-judge.md\`
- \`docs/bot-decision-capture.md\`
- \`docs/prediction-journal-calibration.md\`
- \`docs/prediction-journal-firestore.md\`
- \`docs/prediction-journal-replay-integrity.md\`
- \`docs/shadow-replay-snapshots.md\`

### Backtest și research
- \`docs/backtest-run-manifest.md\`
- \`docs/unified-backtest-cost-model.md\`
- \`docs/stock-walk-forward-evaluation.md\`
- \`docs/deflated-sharpe-and-pbo.md\`
- \`docs/trade-sequence-robustness.md\`
- \`docs/hikyuu-stock-research.md\`
- \`docs/hikyuu-indicator-parity.md\`

### Options
- \`docs/OPTION_PAPER_OPERATIONS_RUNBOOK.md\`
- \`docs/ALPACA_OPTION_LIFECYCLE.md\`
- \`docs/option-lifecycle-audit.md\`
- \`docs/option-lifecycle-position-reconciliation.md\`
- \`docs/option-lifecycle-journal-preservation.md\`
- \`docs/option-server-shadow-adapter.md\`

---

## 11. Primul sprint aprobat (Sprint 1 — Ordine de execuție)

Sprint 1 fixează arhitectura țintă și începe imediat execuția în paralel a colectării forward OPRA și a garanției de paritate Backtest–Shadow, fără a amâna acumularea datelor istorice:

1. **PR 1 — Actualizare Roadmap (`docs/PLATFORM_DEVELOPMENT_ROADMAP.md`):** fixarea priorităților, contractelor tehnice, fișierelor afectate și criteriilor de acceptare.
2. **PR 2 — OPRA Forward Snapshot Recorder *(început imediat, paralel cu PR 3)*:** 15 underlyings inițiale (extensibil 25), 3 sesiuni/zi NY, filtrare DTE 3–60 & moneyness ±20–25%, batch ≤100, proveniență `opra` vs `indicative`, merge `openInterest` + `underlyingPrice`, SHA-256 și stocare imuabilă.
3. **PR 3 — Backtest ↔ Shadow Parity Gate *(început imediat, paralel cu PR 2)*:** evaluator comun determinist `StockCandidateEvaluation` (OHLCV pur + regim macro strict point-in-time), utilizat de Backtest și Shadow.
4. **PR 4 — Committee Consolidation:** migrarea `model`, `promptVersion`, `limitations[]` în `multiAgentCommittee.ts` și eliminarea duplicatului `aiInvestmentCommittee.ts`.
5. **PR 5 — Cross-Bot Portfolio Risk:** delta agregată STOCK + OPTION pe underlying/sector, fallback conservator `±1.0` la delta lipsă/stale, stres `-10%` cu Gamma, păstrând separat colateralul și max loss.
6. **PR 6 — Committee OPTION (P1.5):** suport complet `assetClass: 'OPTION'` în `server/routes/committee.ts` și `optionReview` în `geminiCommitteeAdapter.ts`.
7. **PR 7 — Paper Rehearsal & Gate:** executat imediat ce credențialele Alpaca Paper și infrastructura operațională sunt disponibile în mediul țintă.

### Definition of Done pentru Sprint 1

- Fiecare PR are teste unitare și de integrare `node:test` + fixture-uri adversariale fail-closed.
- `OPRA Forward Snapshot Recorder` marchează explicit `opra` vs `indicative` și exclude `indicative` din calibrarea de lichiditate/spread.
- `StockCandidateEvaluation` produce rezultate identice în Backtest și Shadow pe același snapshot istoric, fără date viitoare de Market Health.
- `portfolioRiskEngine.ts` aplică fallback conservator `±1.0` când delta lipsește/este stale și evaluează stresul `-10%` cu Gamma.
- Nicio modificare de research/AI nu expune tool-uri de execuție broker; Paper/Live nu sunt activate fără rehearsal și gate `PASS`.

---

## 12. Verdict

Platforma are deja o fundație serioasă de control și trasabilitate: order intent, persistent execution ledger, reconciliation, portfolio risk, shadow replay și evidence-bound AI research. Cel mai mare risc de dezvoltare ar fi să dublăm aceste componente prin importarea unor framework-uri externe.

Cea mai mare valoare incrementală vine din patru direcții:

1. **Dovedirea integrității execuției și backtestului** prin testare adversarială, replay și Paper evidence.
2. **Maturizarea Options**: volatility surface, Greeks agregate, stress testing, multi-leg fill simulation și lifecycle accounting complet.
3. **Măsurarea riguroasă a performanței** pe strategie/model/asset, cu trial-uri complete, walk-forward și costuri reale.
4. **Consolidarea intelligence layer-ului AI**: un singur Committee multi-asset, SEC XBRL numeric, specialiști selectivi, thesis review și buget controlat.

Ordinea este intenționată: întâi corectitudine și control, apoi capabilități Options și validare statistică, apoi AI intelligence, iar dynamic allocation/RL rămân opționale și condiționate de dovezi.

**Regula finală:** AI-ul poate îmbunătăți cercetarea și explica dovezile. Numai codul determinist, folosind starea curentă și verificată a contului, poate decide dacă un ordin este permis.