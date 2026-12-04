"""Deflated Sharpe Ratio (DSR) + Probability of Backtest Overfitting (PBO/CSCV).

Fundament: Bailey, Borwein, López de Prado, Zhu — „The Probability of
Backtest Overfitting" (2014) și López de Prado — „Advances in Financial
Machine Learning" (2018), cap. 11 (DSR) și 14 (CSCV/PBO).

Răspunde la doua întrebări pe care sweep-ul pe 12 seeds nu le poate răspunde:
1. DSR  — cât de probabil e ca Sharpe-ul observat al configurației alese
   să fie cu adevărat > 0, DUPĂ corecția pentru faptul că ai ales maximul
   din N încercări?
2. PBO  — probabilitatea ca regula de selecție („ia cel mai bun Sharpe IS")
   să aleagă în afara mostrei o configurație sub-medie.

Utilizare din cod (pentru sweep-ul real al botului):
    from deflated_sharpe import deflated_sharpe_ratio, pbo_cscv
    dsr, details = deflated_sharpe_ratio(returns_best_trial_daily,
                                         sr_trials_annual=[...])
    pbo = pbo_cscv(matrix_days_x_trials)

Sau din linia de comandă cu un CSV de randamente zilnice per trial
(coloane = trial-uri, primul rând = antet):
    python3 deflated_sharpe.py --csv sweep_returns.csv
"""
from __future__ import annotations

import argparse
import itertools
import math
import sys

import numpy as np
from scipy import stats


# ---------------------------------------------------------------- PSR / DSR --

def psr(sr_obs_annual: float, sr_bench_annual: float, T: int,
        skew: float, kurtosis: float) -> float:
    """Probabilistic Sharpe Ratio: P(SR_real > SR_bench | datele observate).

    sr_obs_annual / sr_bench_annual — Sharpe anualizat (× sqrt(252)),
    T — numărul de observații zilnice,
    skew — asimetria randamentelor zilnice,
    kurtosis — curtoza zilnică (normală = 3, NU exces).
    """
    denom = math.sqrt(1.0 - skew * sr_obs_annual +
                      (kurtosis - 1.0) / 4.0 * sr_obs_annual ** 2)
    if denom <= 0:
        return float("nan")
    z = (sr_obs_annual - sr_bench_annual) * math.sqrt(T - 1) / denom
    return float(stats.norm.cdf(z))


def expected_max_sharpe(sr_trials_annual: np.ndarray) -> float:
    """E[max SR] sub ipoteza de independență aproximativă a N încercări.

    Corecția lui Bailey & López de Prado: E[max] ≈ sqrt(V) · ((1-γ)·Φ⁻¹(1-1/N)
    + γ·Φ⁻¹(1-1/(N·e))), γ = constanta Euler–Mascheroni.
    """
    n = len(sr_trials_annual)
    if n < 2:
        return float(sr_trials_annual[0]) if n else float("nan")
    gamma = 0.5772156649015329
    var = float(np.var(sr_trials_annual, ddof=1))
    z1 = stats.norm.ppf(1.0 - 1.0 / n)
    z2 = stats.norm.ppf(1.0 - 1.0 / (n * math.e))
    return float(math.sqrt(var) * ((1 - gamma) * z1 + gamma * z2))


def deflated_sharpe_ratio(best_returns_daily: np.ndarray,
                          sr_trials_annual) -> tuple[float, dict]:
    """DSR = PSR(SR_observat vs. SR_benchmark = E[max dintre N încercări]).

    best_returns_daily — randamentele zilnice ale configurației alese;
    sr_trials_annual — Sharpe anualizat al fiecărei încercări din sweep
    (inclusiv câștigătoarea). Întoarce (probabilitate, detalii).
    """
    r = np.asarray(best_returns_daily, dtype=float)
    r = r[np.isfinite(r)]
    T = len(r)
    sr_obs = float(np.mean(r) / np.std(r, ddof=1) * math.sqrt(252))
    skew = float(stats.skew(r))
    kurt = float(stats.kurtosis(r, fisher=False))
    sr_trials = np.asarray(list(sr_trials_annual), dtype=float)
    bench = expected_max_sharpe(sr_trials)
    dsr = psr(sr_obs, bench, T, skew, kurt)
    naive = psr(sr_obs, 0.0, T, skew, kurt)
    details = {
        "sr_observed_annual": sr_obs,
        "T": T, "skew": skew, "kurtosis": kurt,
        "n_trials": len(sr_trials),
        "sr_benchmark_emax_annual": bench,
        "psr_vs_zero": naive,
        "dsr_vs_emax": dsr,
    }
    return dsr, details


# ---------------------------------------------------------- PBO prin CSCV --

def _sharpe_columns(X: np.ndarray) -> np.ndarray:
    mu = X.mean(axis=0)
    sd = X.std(axis=0, ddof=1)
    sd[sd == 0] = np.nan
    return mu / sd


def pbo_cscv(returns_matrix: np.ndarray, n_blocks: int = 16) -> dict:
    """Probability of Backtest Overfitting prin CSCV (Combinatorially
    Symmetric Cross-Validation).

    returns_matrix — matrice (T zile × N trial-uri) de randamente zilnice,
    aliniate pe aceleași date. Împarte seria în n_blocks blocuri contigue,
    enumeră TOATE împărțirile IS/OOS simetrice (C(n_blocks, n_blocks/2)),
    alege trial-ul cu Sharpe maxim IS și verifică unde ajunge el la OOS.

    PBO = fracția de împărțiri în care „câștigătorul IS" e în jumătatea
    inferioară la OOS (rank relativ ≤ 0.5).
    """
    X = np.asarray(returns_matrix, dtype=float)
    X = X[np.isfinite(X).all(axis=1)]
    T, N = X.shape
    S = n_blocks
    half = S // 2
    if T % S:
        X = X[: (T // S) * S]
        T = X.shape[0]
    blocks = np.array_split(np.arange(T), S)

    # medii și abateri per (bloc, trial) pentru agregare rapidă
    sums = np.stack([X[b].sum(axis=0) for b in blocks])          # S×N
    sqs = np.stack([(X[b] ** 2).sum(axis=0) for b in blocks])    # S×N
    lens = np.array([len(b) for b in blocks])                 # S

    combos = list(itertools.combinations(range(S), half))
    ranks_oos_best = []
    for combo in combos:
        oos = [b for b in range(S) if b not in combo]
        n_is = lens[list(combo)].sum()
        n_oos = lens[list(oos)].sum()
        mu_is = sums[list(combo)].sum(axis=0) / n_is
        mu_oos = sums[list(oos)].sum(axis=0) / n_oos
        var_is = (sqs[list(combo)].sum(axis=0) - n_is * mu_is ** 2) / (n_is - 1)
        var_oos = (sqs[list(oos)].sum(axis=0) - n_oos * mu_oos ** 2) / (n_oos - 1)
        with np.errstate(divide="ignore", invalid="ignore"):
            sr_is = mu_is / np.sqrt(var_is)
            sr_oos = mu_oos / np.sqrt(var_oos)
        best = int(np.nanargmax(sr_is))
        # rank-ul OOS al trial-ului câștigător IS (1 = cel mai slab)
        order = np.argsort(np.nan_to_num(sr_oos, nan=-np.inf))
        rank = int(np.where(order == best)[0][0]) + 1
        ranks_oos_best.append(rank / N)  # rank relativ (0..1])
    ranks_oos_best = np.array(ranks_oos_best)
    pbo = float((ranks_oos_best <= 0.5).mean())
    # logit λ: probabilitatea de a fi în jumătatea bună la OOS
    logit = np.log(ranks_oos_best / (1.0 - ranks_oos_best + 1e-12))
    return {
        "pbo": pbo,
        "n_combinations": len(combos),
        "mean_oos_relrank": float(ranks_oos_best.mean()),
        "mean_lambda_logit": float(logit.mean()),
        "ranks_oos_relrank": ranks_oos_best.tolist(),
        "trials": N, "days": T, "blocks": S,
    }


# ------------------------------------------------------------------ demo --

def demo(n_trials: int = 12, T: int = 378, seed: int = 7) -> dict:
    """Demo pe un sweep sintetic de N „seeds": randamente zilnice normale
    cu Sharpe real al baseline-ului ~0.4 anualizat și variație modestă între
    variante (precum tp/gamma per seed), fereastră de 18 luni — regimul real
    de paper-trading în care se iau decizii. Alege „cel mai bun" după Sharpe
    eșantionat și măsoară cât rămâne după deflație."""
    rng = np.random.default_rng(seed)
    mat = np.zeros((T, n_trials))
    true_sr = []
    for j in range(n_trials):
        mu_true = 0.0003 + rng.normal(0, 0.00006)   # SR real ~ 0.37 ± variație
        sig = 0.0127
        mat[:, j] = rng.normal(mu_true, sig, size=T)
        true_sr.append(mu_true / sig * math.sqrt(252))
    true_sr = np.array(true_sr)

    sample_sr = np.array([mat[:, j].mean() / mat[:, j].std(ddof=1) * math.sqrt(252)
                          for j in range(n_trials)])
    best = int(np.argmax(sample_sr))
    dsr, det = deflated_sharpe_ratio(mat[:, best], sample_sr)
    pbo = pbo_cscv(mat, n_blocks=12)
    return {
        "true_sr": true_sr, "sample_sr": sample_sr, "best": best,
        "dsr_details": det, "pbo": pbo, "matrix": mat,
    }


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="Deflated Sharpe + PBO/CSCV")
    ap.add_argument("--csv", help="CSV: rânduri=zile, coloane=trial-uri")
    ap.add_argument("--demo", action="store_true", help="rulează demo-ul pe 12 seeds")
    args = ap.parse_args()

    if args.csv:
        import pandas as pd
        df = pd.read_csv(args.csv)
        X = df.values.astype(float)
        sr = [_sharpe_columns(X[:, [j]])[0] * math.sqrt(252) for j in range(X.shape[1])]
        best = int(np.argmax(sr))
        dsr, det = deflated_sharpe_ratio(X[:, best], sr)
        res = pbo_cscv(X)
        print("SR per trial (anualizat):", [round(s, 2) for s in sr])
        print("best trial:", best)
        print("detalii DSR:", det)
        print("PBO CSCV:", res)
        sys.exit(0)

    d = demo()
    det, pbo = d["dsr_details"], d["pbo"]
    print("=== DEMO: sweep pe 12 seeds (fereastra 18 luni) ===")
    print("Sharpe-urile eșantionate per seed:",
          [round(s, 2) for s in d["sample_sr"]])
    print(f"câștigător eșantionat: seed {d['best']} "
          f"(SR eșantionat {det['sr_observed_annual']:.2f}, SR real {d['true_sr'][d['best']]:.2f})")
    print(f"E[max SR | 12 încercări] = {det['sr_benchmark_emax_annual']:.2f}")
    print(f"PSR naiv (vs 0)           = {det['psr_vs_zero']:.3f}")
    print(f"DSR (vs E[max])           = {det['dsr_vs_emax']:.3f}")
    print(f"PBO (CSCV, 12 blocuri)    = {pbo['pbo']:.3f} "
          f"din {pbo['n_combinations']} împărțiri IS/OOS")

    # figura demo
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(11, 4.6), constrained_layout=True)
    ax1.hist(d["sample_sr"], bins=8, color="#1a3a6b", alpha=0.75, edgecolor="white")
    ax1.axvline(det["sr_benchmark_emax_annual"], color="#c0392b", ls="--", lw=2,
                label=f"E[max | 12 trial-uri] = {det['sr_benchmark_emax_annual']:.2f}")
    ax1.axvline(d["true_sr"].mean(), color="#27ae60", ls=":", lw=2,
                label=f"SR real mediu = {d['true_sr'].mean():.2f}")
    ax1.axvline(det["sr_observed_annual"], color="#f39c12", lw=2,
                label=f"câștigător eșantionat = {det['sr_observed_annual']:.2f}")
    ax1.set_title("Deflația selecției: Sharpe eșantionat vs real\n(12 seeds, 18 luni)",
                  fontsize=11, fontweight="bold")
    ax1.set_xlabel("Sharpe anualizat")
    ax1.legend(fontsize=8)
    ax2.hist(pbo["ranks_oos_relrank"], bins=np.arange(0, 1.1, 1 / 12),
             color="#1a3a6b", alpha=0.75, edgecolor="white")
    ax2.axvline(0.5, color="#c0392b", ls="--", lw=2,
                label=f"PBO = {pbo['pbo']:.2f}")
    ax2.set_title("Rank-ul OOS al câștigătorului IS\n(1/12 = cel mai slab, 12/12 = cel mai bun)",
                  fontsize=11, fontweight="bold")
    ax2.set_xlabel("rank relativ la OOS")
    ax2.legend(fontsize=8)
    fig.savefig("/home/z/my-project/download/figures/fig_dsr_demo.png", dpi=140)
    print("fig salvată")
