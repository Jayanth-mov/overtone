/**
 * Mixer: one channel strip per playing track (each stem when the source is
 * Stems, a single "Mix" strip when it is Mix) plus the master strip.
 * Strips: stem colour, name, mute/solo (DAW rules: mute wins; Alt-click solo
 * = exclusive), fader with dB readout, post-fader meter with clip light.
 */
import { engine } from '../../audio/engine';
import { shallowEqual, useEngineState } from '../../audio/hooks';
import { DEFAULT_STEM_MIX, anySolo, exclusiveSolo, isAudible } from '../../audio/mixing';
import type { EngineState } from '../../audio/types';
import { Segmented, SmallButton } from '../playbackFx/controls';
import { ChannelStrip, stemColorVar, stemLabel } from './ChannelStrip';
import styles from './MixerPanel.module.css';

const pick = (s: EngineState) => ({
  loaded: s.loaded,
  source: s.source,
  availableStems: s.availableStems,
  pendingStems: s.pendingStems,
  stems: s.stems,
  mixChannel: s.mixChannel,
  masterGain: s.masterGain,
  songId: s.songId,
});

export default function MixerPanel() {
  const s = useEngineState(pick, shallowEqual);
  const stemsMode = s.source === 'stems' && (s.availableStems.length > 0 || s.pendingStems.length > 0);
  const names = s.availableStems;
  const soloActive = anySolo(s.stems, names);
  const hasStems = names.length > 0 || s.pendingStems.length > 0;
  const anyChanged = names.some((n) => {
    const m = s.stems[n] ?? DEFAULT_STEM_MIX;
    return m.muted || m.solo || m.gain !== 1;
  });

  return (
    <div className={styles.root} data-testid="mixer-panel">
      <div className={styles.toolbar}>
        <span className={styles.toolbarLabel}>Source</span>
        <Segmented
          label="Playback source"
          value={s.source}
          onChange={(v) => engine.setSource(v)}
          options={[
            { value: 'mix', label: 'Mix', title: 'Play the original mix' },
            {
              value: 'stems',
              label: 'Stems',
              title: hasStems ? 'Play the separated stems' : 'Stems are available once separation has finished',
              disabled: !hasStems,
            },
          ]}
          testId="mixer-source"
        />
        {stemsMode && (
          <SmallButton
            onClick={() => {
              for (const n of names) engine.setStem(n, { gain: 1, muted: false, solo: false });
            }}
            disabled={!anyChanged}
            title="Reset every stem to 0 dB, unmuted, no solo"
            testId="mixer-reset"
          >
            Reset
          </SmallButton>
        )}
        {s.pendingStems.length > 0 && <span className={styles.toolbarNote}>Loading stems…</span>}
      </div>
      <div className={styles.strips}>
        <div className={styles.channelArea}>
          {!s.loaded && !s.songId && <div className={styles.empty}>No song loaded</div>}
          {s.loaded && !stemsMode && (
            <ChannelStrip
              name="mix"
              title="Mix"
              color={stemColorVar('mix')}
              gain={s.mixChannel.gain}
              muted={s.mixChannel.muted}
              showMuteSolo
              showSolo={false}
              onGain={(g) => engine.setStem('mix', { gain: g })}
              onMute={(m) => engine.setStem('mix', { muted: m })}
              readMeter={() => engine.getStemMeter('mix')}
            />
          )}
          {stemsMode &&
            names.map((n) => {
              const m = s.stems[n] ?? DEFAULT_STEM_MIX;
              return (
                <ChannelStrip
                  key={n}
                  name={n}
                  title={stemLabel(n)}
                  color={stemColorVar(n)}
                  gain={m.gain}
                  muted={m.muted}
                  soloed={m.solo}
                  implicitMute={soloActive && !m.muted && !isAudible(s.stems, n, names)}
                  showMuteSolo
                  onGain={(g) => engine.setStem(n, { gain: g })}
                  onMute={(muted) => engine.setStem(n, { muted })}
                  onSolo={(solo, exclusive) => {
                    if (!exclusive) engine.setStem(n, { solo });
                    else for (const [k, patch] of Object.entries(exclusiveSolo(s.stems, names, n))) engine.setStem(k, patch);
                  }}
                  readMeter={() => engine.getStemMeter(n)}
                />
              );
            })}
          {stemsMode &&
            s.pendingStems.map((n) => (
              <ChannelStrip
                key={`pending-${n}`}
                name={n}
                title={stemLabel(n)}
                color={stemColorVar(n)}
                gain={1}
                showMuteSolo
                loading
                onGain={() => {}}
                readMeter={() => engine.getStemMeter(n)}
              />
            ))}
        </div>
        <ChannelStrip
          name="master"
          title="Master"
          color="var(--ot-accent)"
          gain={s.masterGain}
          showMuteSolo={false}
          master
          onGain={(g) => engine.setMasterGain(g)}
          readMeter={() => engine.getMasterMeter()}
        />
      </div>
    </div>
  );
}
