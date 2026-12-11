const { withDangerousMod } = require('expo/config-plugins');
const fs = require('fs');
const path = require('path');

const BELL_SOUND_FILES = [
  'class_start.wav',
  'class_end.wav',
  'prep_bell.wav',
  'gentle_chime.wav',
];

/**
 * Expo config plugin that copies offline bell WAV assets into
 * android/app/src/main/res/raw/ during prebuild so Notifee channels
 * can play custom bundled sounds without network access.
 */
function withBellSounds(config) {
  return withDangerousMod(config, [
    'android',
    async (modConfig) => {
      const projectRoot = modConfig.modRequest.projectRoot;
      const platformProjectRoot = modConfig.modRequest.platformProjectRoot;
      const sourceDir = path.join(projectRoot, 'assets', 'sounds');
      const targetDir = path.join(platformProjectRoot, 'app', 'src', 'main', 'res', 'raw');

      fs.mkdirSync(targetDir, { recursive: true });
      for (const fileName of BELL_SOUND_FILES) {
        const src = path.join(sourceDir, fileName);
        if (!fs.existsSync(src)) {
          throw new Error(`withBellSounds: missing sound asset at ${src}`);
        }
        fs.copyFileSync(src, path.join(targetDir, fileName));
      }

      return modConfig;
    },
  ]);
}

module.exports = withBellSounds;
