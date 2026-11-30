const fs = require('fs');
const path = require('path');
const { withAndroidManifest, withDangerousMod } = require('@expo/config-plugins');

const LAUNCHER_ALIASES = [
  {
    name: '.MainActivityChatter',
    enabled: 'true',
    label: '@string/app_name',
    icon: '@mipmap/ic_launcher',
    roundIcon: '@mipmap/ic_launcher_round',
  },
  {
    name: '.MainActivityNotes',
    enabled: 'false',
    label: 'Notes',
    icon: '@mipmap/ic_launcher_notes',
    roundIcon: '@mipmap/ic_launcher_notes',
  },
  {
    name: '.MainActivityCalculator',
    enabled: 'false',
    label: 'Calculator',
    icon: '@mipmap/ic_launcher_calc',
    roundIcon: '@mipmap/ic_launcher_calc',
  },
  {
    name: '.MainActivityStudy',
    enabled: 'false',
    label: 'Study',
    icon: '@mipmap/ic_launcher_study',
    roundIcon: '@mipmap/ic_launcher_study',
  },
];

function stripMainLauncherFilters(activity) {
  if (!activity || !Array.isArray(activity['intent-filter'])) return;
  activity['intent-filter'] = activity['intent-filter'].filter((filter) => {
    const actions = (filter.action || []).map((a) => a?.$?.['android:name']);
    const categories = (filter.category || []).map((c) => c?.$?.['android:name']);
    const isMainLauncher =
      actions.includes('android.intent.action.MAIN') &&
      categories.includes('android.intent.category.LAUNCHER');
    return !isMainLauncher;
  });
}

function copyDirRecursive(srcDir, destDir) {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

module.exports = function withAppLauncherAliases(config) {
  config = withAndroidManifest(config, (cfg) => {
    const application = cfg.modResults.manifest.application?.[0];
    if (!application) return cfg;

    const mainActivity = (application.activity || []).find(
      (item) => item?.$?.['android:name'] === '.MainActivity'
    );
    stripMainLauncherFilters(mainActivity);

    const existing = application['activity-alias'] || [];
    const aliasNames = new Set(LAUNCHER_ALIASES.map((a) => a.name));
    const retained = existing.filter((item) => !aliasNames.has(item?.$?.['android:name']));

    const generated = LAUNCHER_ALIASES.map((preset) => ({
      $: {
        'android:name': preset.name,
        'android:targetActivity': '.MainActivity',
        'android:enabled': preset.enabled,
        'android:exported': 'true',
        'android:label': preset.label,
        'android:icon': preset.icon,
        'android:roundIcon': preset.roundIcon,
      },
      'intent-filter': [
        {
          action: [{ $: { 'android:name': 'android.intent.action.MAIN' } }],
          category: [{ $: { 'android:name': 'android.intent.category.LAUNCHER' } }],
        },
      ],
    }));

    application['activity-alias'] = [...retained, ...generated];
    return cfg;
  });

  config = withDangerousMod(config, [
    'android',
    async (cfg) => {
      const srcRes = path.join(cfg.modRequest.projectRoot, 'assets', 'alias-icons');
      const destRes = path.join(cfg.modRequest.platformProjectRoot, 'app', 'src', 'main', 'res');
      copyDirRecursive(srcRes, destRes);
      return cfg;
    },
  ]);

  return config;
};
