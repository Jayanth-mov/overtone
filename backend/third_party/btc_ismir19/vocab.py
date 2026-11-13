# Vendored from https://github.com/jayg996/BTC-ISMIR19 (commit 2682317; MIT licence, see LICENSE):
# the large-vocabulary label table from utils/mir_eval_modules.py and the model/feature settings
# from run_config.yaml (with the large-vocabulary overrides that test.py applies).

root_list = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']
quality_list = ['min', 'maj', 'dim', 'aug', 'min6', 'maj6', 'min7', 'minmaj7', 'maj7', '7', 'dim7', 'hdim7', 'sus2', 'sus4']


def idx2voca_chord():
    idx2voca_chord = {}
    idx2voca_chord[169] = 'N'
    idx2voca_chord[168] = 'X'
    for i in range(168):
        root = i // 14
        root = root_list[root]
        quality = i % 14
        quality = quality_list[quality]
        if i % 14 != 1:
            chord = root + ':' + quality
        else:
            chord = root
        idx2voca_chord[i] = chord
    return idx2voca_chord


# run_config.yaml "mp3" and "feature" sections
SONG_HZ = 22050
INST_LEN = 10.0          # seconds of audio per CQT chunk
N_BINS = 144
BINS_PER_OCTAVE = 24
HOP_LENGTH = 2048

# run_config.yaml "model" section, large vocabulary
MODEL_CONFIG = {
    'feature_size': 144,
    'timestep': 108,
    'num_chords': 170,
    'input_dropout': 0.2,
    'layer_dropout': 0.2,
    'attention_dropout': 0.2,
    'relu_dropout': 0.2,
    'num_layers': 8,
    'num_heads': 4,
    'hidden_size': 128,
    'total_key_depth': 128,
    'total_value_depth': 128,
    'filter_size': 128,
    'loss': 'ce',
    'probs_out': False,
}
