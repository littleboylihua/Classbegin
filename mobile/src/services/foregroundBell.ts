import { BellEvent, BellSoundId } from '../domain/types';

export interface AudioPlayerLike {
  play(sound: BellSoundId): Promise<void>;
}

/**
 * Deduplicates foreground vs background bell playback:
 * when active, plays audio directly via the app player and cancels any duplicate OS notification;
 * when backgrounded, delegates playback and alert presentation to the OS notification channel.
 */
export async function handleIncomingBell(
  event: BellEvent,
  appState: 'active' | 'background',
  player: AudioPlayerLike,
  cancelDisplayed?: (id: string) => Promise<void>,
): Promise<'played_foreground' | 'delegated_os_notification'> {
  if (appState === 'active') {
    await player.play(event.sound);
    if (cancelDisplayed) {
      await cancelDisplayed(event.id);
    }
    return 'played_foreground';
  }

  return 'delegated_os_notification';
}

function getSoundAssetSource(sound: BellSoundId): number {
  switch (sound) {
    case 'class_start':
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      return require('../../assets/sounds/class_start.wav') as number;
    case 'class_end':
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      return require('../../assets/sounds/class_end.wav') as number;
    case 'prep_bell':
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      return require('../../assets/sounds/prep_bell.wav') as number;
    case 'gentle_chime':
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      return require('../../assets/sounds/gentle_chime.wav') as number;
  }
}

interface ExpoAudioSoundInstance {
  unloadAsync(): Promise<unknown>;
}

interface ExpoAudioModuleLike {
  Audio: {
    Sound: {
      createAsync(
        source: number,
        initialStatus?: { shouldPlay?: boolean },
        onPlaybackStatusUpdate?: (status: { isLoaded: boolean; didJustFinish?: boolean }) => void,
      ): Promise<{ sound: ExpoAudioSoundInstance }>;
    };
  };
}

/**
 * Creates a lazy expo-av audio player for foreground bell playback and manual auditioning.
 */
export function createExpoAudioPlayer(): AudioPlayerLike {
  return {
    async play(soundId: BellSoundId): Promise<void> {
      // Lazy require prevents Node Jest runs from loading Expo native audio modules.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { Audio } = require('expo-av') as ExpoAudioModuleLike;
      const source = getSoundAssetSource(soundId);

      let loadedSound: ExpoAudioSoundInstance | null = null;
      let pendingUnload = false;
      const { sound } = await Audio.Sound.createAsync(source, { shouldPlay: true }, (status) => {
        if (status.isLoaded && status.didJustFinish) {
          if (loadedSound) {
            const target = loadedSound;
            loadedSound = null;
            void target.unloadAsync().catch(() => undefined);
          } else {
            pendingUnload = true;
          }
        }
      });
      if (pendingUnload) {
        void sound.unloadAsync().catch(() => undefined);
      } else {
        loadedSound = sound;
      }
    },
  };
}
