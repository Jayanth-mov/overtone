# ismir2019_chord (vendored)

Inference code of **"Large-Vocabulary Chord Transcription via Chord Structure Decomposition"**
(Junyan Jiang, Ke Chen, Wei Li, Gus Xia, ISMIR 2019), used by the Overtone `harmony` tool.

- Upstream: https://github.com/music-x-lab/ISMIR2019-Large-Vocabulary-Chord-Recognition
- Commit: `481f4ce703f8822b99f4037e9104ba1760e21ea3`
- Licence: MIT (`LICENSE`, copyright 2023 Music X Lab). The pretrained weights (`cache_data/*.sdict`
  in the upstream repo) are published under the same licence; they are *not* copied here:
  `python -m overtone_harmony setup` downloads them into `models/harmony/ismir2019/` and checks
  their SHA-256.

| File | Upstream source | Changes |
|---|---|---|
| `chordnet.py` | `chordnet_ismir_naive.py` (`ChordNet`, `CNNFeatureExtractor`, constants), `chord_recognition.py` (model names), `settings.py`/`extractors/cqt.py` (feature settings) | inference only: the `mir.nn` `NetworkBehavior` base (CUDA-only device handling, training, loss) replaced by `nn.Module`; same layers, layer names and forward pass |
| `complex_chord.py` | `complex_chord.py` | none |
| `xhmm_ismir.py` | `extractors/xhmm_ismir.py` | `np.int` → `int` (removed in NumPy 1.24); package-relative import |
| `data/*_chord_list.txt` | `data/` | none (chord dictionaries: `submission` is the upstream default) |

Overtone uses `ChordNet.inference` (five models averaged) and `XHMMDecoder.get_chord_tag_obs`
(per-frame log-likelihood of every chord in the dictionary). Decoding (beat-synchronous or
frame-level Viterbi) is Overtone's own, in `backend/tools/harmony/overtone_harmony/decode.py`.
