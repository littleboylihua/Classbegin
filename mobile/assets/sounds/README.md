# ClassBegin Bell Sound Assets

All audio files in this directory are self-synthesized CC0-1.0 (Public Domain) 16-bit signed PCM mono WAV chimes at 22,050 Hz, bundled for offline Android Notifee channels (`android/app/src/main/res/raw/`) and foreground `expo-av` playback.

| File | Resource Name | Duration | Description |
| --- | --- | --- | --- |
| `class_start.wav` | `class_start` | 1.15s | Ascending C5–E5–G5 harmonic chime for class/study start |
| `class_end.wav` | `class_end` | 1.25s | Descending G5–E5–C5 resolving chime for break/class end |
| `prep_bell.wav` | `prep_bell` | 0.90s | Crisp A4–D5 two-pulse preparatory alert chime |
| `gentle_chime.wav` | `gentle_chime` | 1.40s | Soft F4–C5–A5 harmonic chime for gentle routine reminders |

## Android Packaging

The Expo config plugin `mobile/plugins/withBellSounds.js` copies these 4 `.wav` files into `android/app/src/main/res/raw/` during `expo prebuild` so Android notification channels (`bell_class_start`, `bell_class_end`, `bell_prep_bell`, `bell_gentle_chime`) resolve them by resource name without extension.
