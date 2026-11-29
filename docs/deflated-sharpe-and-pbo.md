# Deflated Sharpe Ratio and Probability of Backtest Overfitting

This increment adds two separate statistical diagnostics to the STOCK research toolkit:

- `calculateDeflatedSharpeRatio` adjusts a selected strategy's Sharpe evidence for non-normal returns and multiple independent trials.
- `calculateProbabilityBacktestOverfitting` applies combinatorially symmetric cross-validation (CSCV) to the complete, synchronized return matrix of all tested candidate configurations.

These functions are diagnostics, not trading permissions or automatic strategy-promotion gates.

## Deflated Sharpe Ratio (DSR)

The DSR implementation uses the selected candidate's raw periodic return series and the Sharpe estimates of the complete tested candidate library.

Inputs:
- `selectedStrategyReturns`: non-annualized periodic net returns for the selected strategy;
- `trialSharpeEstimates`: Sharpe estimates for every tested configuration, including failed or unselected trials, all calculated at the same return frequency and convention;
- `effectiveIndependentTrialCount`: researcher-supplied effective number of independent trials, no greater than the supplied complete trial library.

The expected maximum-Sharpe threshold is estimated using the extreme-value approximation:

`SR_expected_max = mean(trial Sharpe) + stdev(trial Sharpe) * ((1 - gamma) * Z^-1(1 - 1/N_eff) + gamma * Z^-1(1 - 1/(N_eff * e)) )`

where `gamma` is the Euler–Mascheroni constant, `Z^-1` is the inverse standard-normal CDF, and `N_eff` is the effective independent trial count.

The DSR probability is the probabilistic Sharpe formula evaluated at that expected-maximum threshold:

`DSR = Z( (SR_observed - SR_expected_max) * sqrt(T - 1) / sqrt(1 - skew * SR_observed + ((kurtosis - 1) / 4) * SR_observed^2) )`

The kurtosis convention is explicitly **non-excess**: a Normal return distribution has kurtosis 3. Sharpe and moments remain at the native return frequency; the implementation does not annualize values.

The code checks that the selected strategy's Sharpe is present in the supplied trial list. The effective independent trial count must be at least two and no greater than the reported trial count. The report flags low observation counts and low effective trial counts instead of silently treating them as adequate.

Because dependence among configurations is not inferred, the researcher must estimate an effective independent trial count. The list of trial Sharpes must still include the complete search, including losing configurations.

## Probability of Backtest Overfitting (PBO) using CSCV

The PBO implementation accepts the full return time series for every strategy configuration:

`candidates = [{ id, returns: [...] }, ...]`

All candidate series must be time-synchronized, have identical observation counts, and use the same return convention. The caller must explicitly attest both `allTrialsIncluded: true` and `observationsSynchronized: true`.

The CSCV procedure:
1. Divides the common time series into an even number `S` of equal, contiguous slices.
2. Enumerates all `C(S, S/2)` combinations of `S/2` slices as in-sample; the complementary slices form out-of-sample.
3. Selects the highest-Sharpe candidate in-sample (ties are resolved deterministically by candidate input order).
4. Ranks that selected candidate among all candidates by out-of-sample Sharpe, using average ranks for ties.
5. Converts its rank to `omega = rank / (N + 1)` and the logit `lambda = log(omega / (1 - omega))`.
6. Reports PBO as the fraction of combinations with a negative logit, i.e. the in-sample winner ranks below the OOS median.

The implementation reports the full split count, PBO, relative-rank/logit distributions, candidate selection counts and the proportion of tie-dominated OOS splits. A low PBO accompanied by extensive ties or a small candidate library should not be read as strong evidence of robustness.

The report separately flags:
- fewer than ten candidates, where OOS rank resolution is coarse;
- too few observations per slice for the configured minimum.

The caller-provided complete-trial attestation is essential. Omitting unselected or unsuccessful configurations can bias PBO downward. The algorithm cannot independently verify that attestation or timestamp alignment.

## Resource and input guards

- DSR bounds the number of return observations and trial Sharpe estimates and rejects non-finite or degenerate return moments.
- PBO bounds the number of candidates, slices, combinations and total metric evaluations.
- CSCV requires an even slice count between 4 and 18 and an observation count divisible evenly by the slice count.
- Candidate IDs must be unique; candidate return series must be finite and equal length.
- No DSR/PBO calculation is attempted on incomplete or unsynchronized PBO input.

## Interpretation and limitations

DSR adjusts for non-normality and the expected maximum Sharpe from multiple trials under an approximate Normal distribution of trial Sharpe estimates. Its quality depends on the accuracy of the effective independent trial count and the completeness of the trial library.

PBO measures the tendency of the IS selection procedure to choose candidates that rank below the OOS median across symmetric recombinations of the supplied history. CSCV is not a chronological deployment path and does not replace the rolling frozen-OOS walk-forward evaluator.

Neither statistic proves that future performance will be positive. Neither automatically promotes a strategy. They do not address omitted trials, hidden data leakage within a candidate, changing market regimes, intratrade mark-to-market, concurrent strategy dependence, execution capacity or broker-specific options risk.

This increment does not implement purged label construction, automatic effective-trial estimation, parameter sensitivity, regime-conditioned robustness, or an OPTION-specific return matrix. OPTION quotes/IV, tail risk, early exercise, assignment, adjusted deliverables and settlement remain separate work.
