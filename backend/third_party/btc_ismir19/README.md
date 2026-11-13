# btc_ismir19 (vendored)

Inference code of **BTC, "A Bi-Directional Transformer for Musical Chord Recognition"**
(Jonggwon Park, Kyoyun Choi, Sungwook Jeon, Dokyun Kim, Jonghun Park, ISMIR 2019), used by the
Overtone `harmony` tool as the alternative chord model (`--model btc`).

- Upstream: https://github.com/jayg996/BTC-ISMIR19
- Commit: `2682317be668032e6e4b269ded36adaa2ad57df0`
- Licence: MIT (`LICENSE`, copyright 2019 Jonggwon Park). The large-vocabulary weights
  (`test/btc_model_large_voca.pt` upstream) are published under the same licence; they are *not*
  copied here: `python -m overtone_harmony setup` downloads them into `models/harmony/btc/` and
  checks their SHA-256.

| File | Upstream source | Changes |
|---|---|---|
| `btc_model.py` | `btc_model.py` | package-relative imports; yaml `HParams` loader and `__main__` smoke test dropped; timing signal moved to the input's device (Apple MPS) |
| `transformer_modules.py` | `utils/transformer_modules.py` | `np.float` → `np.float64` (removed in NumPy 1.24); attention mask moved to the logits' device (MPS) |
| `vocab.py` | `utils/mir_eval_modules.py` (`idx2voca_chord`), `run_config.yaml` | label table and the model/feature settings as Python constants |

Overtone computes the features itself (`overtone_harmony/models.py`: 22.05 kHz mono,
`librosa.cqt` 144 bins, 24 bins/octave, hop 2048, `log(|C| + 1e-6)`, normalised with the
checkpoint's mean/std) and runs the model on 108-frame windows with 50 % overlap instead of
upstream's back-to-back windows.
