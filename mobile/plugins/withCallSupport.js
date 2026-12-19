const fs = require('fs');
const path = require('path');
const {
  AndroidConfig,
  withAndroidManifest,
  withAppBuildGradle,
  withDangerousMod,
  withMainActivity,
  withMainApplication,
} = require('@expo/config-plugins');

const NATIVE_KOTLIN_FILES = [
  'CallPushBridge.kt',
  'CallActionReceiver.kt',
  'CallForegroundService.kt',
  'ChatterConnectionService.kt',
  'IncomingCallActivity.kt',
  'ActiveCallActivity.kt',
  'CallAmbientBackdrop.kt',
  'NativeLiveKitEngine.kt',
  'ChatterFirebaseMessagingService.kt',
  'CallPushPackage.kt',
  'AppUpdaterModule.kt',
  'AppCloseCleanupService.kt',
  'CallDiagnosticsLog.kt',
  'ClientLogUploadWorker.kt',
];

const FILE_PATHS_XML = `<?xml version="1.0" encoding="utf-8"?>
<paths xmlns:android="http://schemas.android.com/apk/res/android">
  <cache-path name="apk_updates" path="updates/" />
</paths>
`;

const REQUIRED_PERMISSIONS = [
  'android.permission.CAMERA',
  'android.permission.RECORD_AUDIO',
  'android.permission.MODIFY_AUDIO_SETTINGS',
  'android.permission.ACCESS_NETWORK_STATE',
  'android.permission.WAKE_LOCK',
  'android.permission.BLUETOOTH',
  'android.permission.BLUETOOTH_CONNECT',
  'android.permission.VIBRATE',
  'android.permission.POST_NOTIFICATIONS',
  'android.permission.USE_FULL_SCREEN_INTENT',
  'android.permission.FOREGROUND_SERVICE',
  'android.permission.FOREGROUND_SERVICE_PHONE_CALL',
  'android.permission.FOREGROUND_SERVICE_MICROPHONE',
  'android.permission.FOREGROUND_SERVICE_CAMERA',
  'android.permission.MANAGE_OWN_CALLS',
  'android.permission.USE_BIOMETRIC',
  'android.permission.USE_FINGERPRINT',
  'android.permission.SYSTEM_ALERT_WINDOW',
  'android.permission.REQUEST_INSTALL_PACKAGES',
];

function ensureApkFileProvider(application) {
  application.provider = application.provider || [];
  const name = '.ChatterApkFileProvider';
  let entry = application.provider.find((item) => item?.$?.['android:name'] === name);
  const providerObj = {
    $: {
      'android:name': name,
      'android:authorities': '${applicationId}.apkfileprovider',
      'android:exported': 'false',
      'android:grantUriPermissions': 'true',
    },
    'meta-data': [
      {
        $: {
          'android:name': 'android.support.FILE_PROVIDER_PATHS',
          'android:resource': '@xml/file_paths',
        },
      },
    ],
  };
  if (!entry) {
    application.provider.push(providerObj);
  } else {
    Object.assign(entry, providerObj);
  }
}

function ensureActivity(application, name, attrs) {
  application.activity = application.activity || [];
  let entry = application.activity.find((item) => item?.$?.['android:name'] === name);
  if (!entry) {
    entry = { $: { 'android:name': name, ...attrs } };
    application.activity.push(entry);
  } else {
    entry.$ = { ...entry.$, ...attrs };
  }
  return entry;
}

function ensureReceiver(application, name, attrs) {
  application.receiver = application.receiver || [];
  let entry = application.receiver.find((item) => item?.$?.['android:name'] === name);
  if (!entry) {
    entry = { $: { 'android:name': name, ...attrs } };
    application.receiver.push(entry);
  } else {
    entry.$ = { ...entry.$, ...attrs };
  }
  return entry;
}

function ensureFcmService(application) {
  application.service = application.service || [];

  // Explicitly strip expo-notifications' default ExpoFirebaseMessagingService from the merged manifest
  // so Android/Firebase deterministically routes 100% of FCM messages (calls, texts, voices) to
  // ChatterFirebaseMessagingService (which subclasses ExpoFirebaseMessagingService).
  const expoFcmName = 'expo.modules.notifications.service.ExpoFirebaseMessagingService';
  let expoEntry = application.service.find((item) => item?.$?.['android:name'] === expoFcmName);
  const removeAttrs = {
    'android:name': expoFcmName,
    'tools:node': 'remove',
  };
  if (!expoEntry) {
    application.service.push({ $: removeAttrs });
  } else {
    expoEntry.$ = removeAttrs;
    delete expoEntry['intent-filter'];
  }

  const name = '.ChatterFirebaseMessagingService';
  let entry = application.service.find((item) => item?.$?.['android:name'] === name);
  if (!entry) {
    entry = {
      $: {
        'android:name': name,
        'android:exported': 'false',
      },
      'intent-filter': [
        {
          $: { 'android:priority': '10' },
          action: [{ $: { 'android:name': 'com.google.firebase.MESSAGING_EVENT' } }],
        },
      ],
    };
    application.service.push(entry);
  } else {
    entry.$ = {
      ...entry.$,
      'android:exported': 'false',
    };
    entry['intent-filter'] = [
      {
        $: { 'android:priority': '10' },
        action: [{ $: { 'android:name': 'com.google.firebase.MESSAGING_EVENT' } }],
      },
    ];
  }
}

function ensureAppCloseService(application) {
  application.service = application.service || [];
  const name = '.AppCloseCleanupService';
  let entry = application.service.find((item) => item?.$?.['android:name'] === name);
  const serviceAttrs = {
    'android:name': name,
    'android:exported': 'false',
    'android:stopWithTask': 'false',
  };
  if (!entry) {
    application.service.push({ $: serviceAttrs });
  } else {
    entry.$ = { ...entry.$, ...serviceAttrs };
  }
}

function ensureCallForegroundService(application) {
  application.service = application.service || [];
  const name = '.CallForegroundService';
  let entry = application.service.find((item) => item?.$?.['android:name'] === name);
  const serviceAttrs = {
    'android:name': name,
    'android:exported': 'false',
    'android:stopWithTask': 'false',
    'android:foregroundServiceType': 'phoneCall|microphone|camera',
  };
  if (!entry) {
    application.service.push({ $: serviceAttrs });
  } else {
    entry.$ = { ...entry.$, ...serviceAttrs };
  }
}

function ensureTelecomConnectionService(application) {
  application.service = application.service || [];
  const name = '.ChatterConnectionService';
  let entry = application.service.find((item) => item?.$?.['android:name'] === name);
  const serviceAttrs = {
    'android:name': name,
    'android:permission': 'android.permission.BIND_TELECOM_CONNECTION_SERVICE',
    'android:exported': 'true',
  };
  const intentFilter = [
    {
      action: [{ $: { 'android:name': 'android.telecom.ConnectionService' } }],
    },
  ];
  if (!entry) {
    application.service.push({
      $: serviceAttrs,
      'intent-filter': intentFilter,
    });
  } else {
    entry.$ = { ...entry.$, ...serviceAttrs };
    entry['intent-filter'] = intentFilter;
  }
}

/**
 * Finds the matching closing brace '}' for the opening brace at `openIdx`,
 * skipping Groovy/Java comments and quoted strings.
 */
function findClosingBrace(source, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      const nl = source.indexOf('\n', i + 2);
      if (nl === -1) break;
      i = nl;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end === -1) break;
      i = end + 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < source.length) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === quote) break;
        i++;
      }
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

module.exports = function withCallSupport(config) {
  config = AndroidConfig.Permissions.withPermissions(config, REQUIRED_PERMISSIONS);

  config = withAndroidManifest(config, (cfg) => {
    const manifest = cfg.modResults.manifest;
    manifest.$ = manifest.$ || {};
    if (!manifest.$['xmlns:tools']) {
      manifest.$['xmlns:tools'] = 'http://schemas.android.com/tools';
    }
    const application = manifest.application?.[0];
    if (!application) return cfg;

    application.$ = application.$ || {};
    application.$['android:allowBackup'] = 'false';

    const mainActivity = (application.activity || []).find(
      (item) => item?.$?.['android:name'] === '.MainActivity'
    );
    if (mainActivity) {
      delete mainActivity.$['android:supportsPictureInPicture'];
      const currentChanges = mainActivity.$['android:configChanges'] || '';
      if (!currentChanges.includes('assetsPaths')) {
        mainActivity.$['android:configChanges'] = currentChanges
          ? `${currentChanges}|assetsPaths`
          : 'keyboard|keyboardHidden|orientation|screenSize|screenLayout|uiMode|smallestScreenSize|assetsPaths';
      }
    }

    ensureActivity(application, '.IncomingCallActivity', {
      'android:exported': 'false',
      'android:excludeFromRecents': 'true',
      'android:launchMode': 'singleTop',
      'android:showWhenLocked': 'true',
      'android:turnScreenOn': 'true',
      'android:screenOrientation': 'portrait',
      'android:configChanges': 'keyboard|keyboardHidden|orientation|screenSize|screenLayout|smallestScreenSize|uiMode',
      'android:taskAffinity': '',
      'android:theme': '@android:style/Theme.DeviceDefault.NoActionBar',
    });

    ensureActivity(application, '.ActiveCallActivity', {
      'android:exported': 'false',
      'android:launchMode': 'singleTop',
      'android:showWhenLocked': 'true',
      'android:turnScreenOn': 'true',
      'android:supportsPictureInPicture': 'true',
      'android:resizeableActivity': 'true',
      'android:screenOrientation': 'portrait',
      'android:taskAffinity': 'com.kavindu.chatter.call',
      'android:configChanges': 'keyboard|keyboardHidden|orientation|screenSize|screenLayout|smallestScreenSize|uiMode',
      'android:theme': '@android:style/Theme.DeviceDefault.NoActionBar',
    });

    ensureReceiver(application, '.CallActionReceiver', {
      'android:exported': 'false',
    });

    ensureApkFileProvider(application);
    ensureFcmService(application);
    ensureAppCloseService(application);
    ensureCallForegroundService(application);
    ensureTelecomConnectionService(application);

    return cfg;
  });

  config = withAppBuildGradle(config, (cfg) => {
    let contents = cfg.modResults.contents;
    if (!contents.includes('expo.modules.notifications')) {
      const notifBlock = [
        '    if (findProject(":expo-notifications") != null) {',
        '        implementation(project(":expo-notifications"))',
        '    } else {',
        '        def expoNotifPkg = new groovy.json.JsonSlurper().parse(',
        '            new File(rootDir, "../node_modules/expo-notifications/package.json")',
        '        )',
        '        implementation("host.exp.exponent:expo.modules.notifications:${expoNotifPkg.version}")',
        '    }',
        '    implementation("com.google.firebase:firebase-messaging:25.0.1")',
      ].join('\n');
      // Insert at the end of top-level `dependencies { ... }` so nested if/else blocks are never split.
      const depsMatch = /^dependencies\s*\{/m.exec(contents);
      const openIdx = depsMatch ? contents.indexOf('{', depsMatch.index) : -1;
      const closeIdx = openIdx !== -1 ? findClosingBrace(contents, openIdx) : -1;
      if (closeIdx !== -1) {
        const prefix = contents.slice(0, closeIdx).replace(/[ \t]*$/, '');
        const sep = prefix.endsWith('\n') ? '' : '\n';
        contents = `${prefix}${sep}\n${notifBlock}\n${contents.slice(closeIdx)}`;
      } else {
        contents = contents.replace(
          /(implementation\(["']com\.facebook\.react:react-android["']\))/,
          (_, m) => `${m}\n\n${notifBlock}`
        );
      }
    }
    if (!contents.includes('io.livekit:livekit-android')) {
      const livekitBlock = [
        '    implementation("io.livekit:livekit-android:2.31.0")',
      ].join('\n');
      const depsMatch2 = /^dependencies\s*\{/m.exec(contents);
      const openIdx2 = depsMatch2 ? contents.indexOf('{', depsMatch2.index) : -1;
      const closeIdx2 = openIdx2 !== -1 ? findClosingBrace(contents, openIdx2) : -1;
      if (closeIdx2 !== -1) {
        const prefix = contents.slice(0, closeIdx2).replace(/[ \t]*$/, '');
        const sep = prefix.endsWith('\n') ? '' : '\n';
        contents = `${prefix}${sep}\n${livekitBlock}\n${contents.slice(closeIdx2)}`;
      }
    }
    if (!contents.includes('androidx.palette:palette-ktx')) {
      const paletteBlock = [
        '    implementation("androidx.palette:palette-ktx:1.0.0")',
      ].join('\n');
      const depsMatch3 = /^dependencies\s*\{/m.exec(contents);
      const openIdx3 = depsMatch3 ? contents.indexOf('{', depsMatch3.index) : -1;
      const closeIdx3 = openIdx3 !== -1 ? findClosingBrace(contents, openIdx3) : -1;
      if (closeIdx3 !== -1) {
        const prefix = contents.slice(0, closeIdx3).replace(/[ \t]*$/, '');
        const sep = prefix.endsWith('\n') ? '' : '\n';
        contents = `${prefix}${sep}\n${paletteBlock}\n${contents.slice(closeIdx3)}`;
      }
    }
    if (!contents.includes('androidx.work:work-runtime-ktx')) {
      const workBlock = [
        '    implementation("androidx.work:work-runtime-ktx:2.10.0")',
      ].join('\n');
      const depsMatch4 = /^dependencies\s*\{/m.exec(contents);
      const openIdx4 = depsMatch4 ? contents.indexOf('{', depsMatch4.index) : -1;
      const closeIdx4 = openIdx4 !== -1 ? findClosingBrace(contents, openIdx4) : -1;
      if (closeIdx4 !== -1) {
        const prefix = contents.slice(0, closeIdx4).replace(/[ \t]*$/, '');
        const sep = prefix.endsWith('\n') ? '' : '\n';
        contents = `${prefix}${sep}\n${workBlock}\n${contents.slice(closeIdx4)}`;
      }
    }
    if (!contents.includes('039a35aefab7747c557242fa216c9ea11743b604')) {
      const resolutionBlock = [
        '',
        'configurations.all {',
        '    resolutionStrategy {',
        '        force("io.github.webrtc-sdk:android-prefixed:150.7871.04")',
        '        force("com.github.davidliu:audioswitch:039a35aefab7747c557242fa216c9ea11743b604")',
        '    }',
        '}',
        '',
      ].join('\n');
      contents = `${contents.trimEnd()}\n${resolutionBlock}`;
    }
    if (!contents.includes('CMAKE_OBJECT_PATH_MAX')) {
      contents = contents.replace(
        /(defaultConfig\s*\{)/,
        `$1\n        if (System.getProperty("os.name").toLowerCase().contains("windows")) {\n            externalNativeBuild {\n                cmake {\n                    arguments "-DCMAKE_OBJECT_PATH_MAX=230"\n                }\n            }\n        }`
      );
      contents = contents.replace(
        /(android\s*\{)/,
        `$1\n    if (System.getProperty("os.name").toLowerCase().contains("windows")) {\n        externalNativeBuild {\n            cmake {\n                buildStagingDirectory new File(rootDir.toPath().root.toString(), ".c")\n            }\n        }\n    }`
      );
    }
    if (!contents.includes('keystore.properties')) {
      contents = contents.replace(
        /(signingConfigs\s*\{\s*\n\s*debug\s*\{[\s\S]*?\n\s*\})/,
        `$1\n        release {\n            def ksPropsFile = new File(rootDir.parentFile, "keystore.properties")\n            if (ksPropsFile.exists()) {\n                def ksProps = new Properties()\n                ksPropsFile.withInputStream { ksProps.load(it) }\n                storeFile new File(rootDir.parentFile, ksProps.getProperty("storeFile"))\n                storePassword ksProps.getProperty("storePassword")\n                keyAlias ksProps.getProperty("keyAlias")\n                keyPassword ksProps.getProperty("keyPassword")\n            }\n        }`
      );
      contents = contents.replace(
        /(buildTypes\s*\{[\s\S]*?release\s*\{[\s\S]*?)signingConfig signingConfigs\.debug/,
        `$1def ksPropsFile = new File(rootDir.parentFile, "keystore.properties")\n            signingConfig ksPropsFile.exists() ? signingConfigs.release : signingConfigs.debug`
      );
    }
    cfg.modResults.contents = contents;
    return cfg;
  });

  config = withDangerousMod(config, [
    'android',
    async (cfg) => {
      const pkg = cfg.android?.package || 'com.kavindu.chatter';
      const pkgPath = pkg.replace(/\./g, path.sep);
      const srcDir = path.join(cfg.modRequest.projectRoot, 'plugins', 'native-android');
      const destDir = path.join(cfg.modRequest.platformProjectRoot, 'app', 'src', 'main', 'java', pkgPath);
      fs.mkdirSync(destDir, { recursive: true });
      for (const fileName of NATIVE_KOTLIN_FILES) {
        const srcFile = path.join(srcDir, fileName);
        if (fs.existsSync(srcFile)) {
          fs.copyFileSync(srcFile, path.join(destDir, fileName));
        }
      }

      const filePathsDest = path.join(
        cfg.modRequest.platformProjectRoot,
        'app',
        'src',
        'main',
        'res',
        'xml',
        'file_paths.xml'
      );
      fs.mkdirSync(path.dirname(filePathsDest), { recursive: true });
      fs.writeFileSync(filePathsDest, FILE_PATHS_XML, 'utf8');

      return cfg;
    },
  ]);

  config = withMainApplication(config, (cfg) => {
    let contents = cfg.modResults.contents;
    if (!contents.includes('add(CallPushPackage())')) {
      if (contents.includes('add(StickerIntentPackage())')) {
        contents = contents.replace(
          /(add\(StickerIntentPackage\(\)\))/,
          '$1\n          add(CallPushPackage())'
        );
      } else if (contents.includes('// add(MyReactNativePackage())')) {
        contents = contents.replace(
          '// add(MyReactNativePackage())',
          '// add(MyReactNativePackage())\n          add(CallPushPackage())'
        );
      } else {
        contents = contents.replace(
          /(PackageList\(this\)\.packages\.apply\s*\{)/,
          '$1\n          add(CallPushPackage())'
        );
      }
    }
    contents = contents.replace(/\s*LowLatencyWebRtcConfig\.apply\(this\)\r?\n?/g, '\n');
    if (!contents.includes('NativeLiveKitEngine.warmUpWebRtc(this)')) {
      contents = contents.replace(
        'ApplicationLifecycleDispatcher.onApplicationCreate(this)',
        'ApplicationLifecycleDispatcher.onApplicationCreate(this)\n    CallDiagnosticsLog.init(this)\n    ClientLogUploadWorker.scheduleDailyUpload(this)\n    NativeLiveKitEngine.warmUpWebRtc(this)'
      );
    } else if (!contents.includes('ClientLogUploadWorker.scheduleDailyUpload(this)')) {
      contents = contents.replace(
        'NativeLiveKitEngine.warmUpWebRtc(this)',
        'CallDiagnosticsLog.init(this)\n    ClientLogUploadWorker.scheduleDailyUpload(this)\n    NativeLiveKitEngine.warmUpWebRtc(this)'
      );
    }
    cfg.modResults.contents = contents;
    return cfg;
  });

  config = withMainActivity(config, (cfg) => {
    let contents = cfg.modResults.contents;
    if (!contents.includes('import android.content.Intent')) {
      contents = contents.replace(
        'import android.os.Build',
        'import android.content.Intent\nimport android.os.Build'
      );
    }
    if (!contents.includes('import android.view.WindowManager')) {
      contents = contents.replace(
        'import android.os.Build',
        'import android.os.Build\nimport android.view.WindowManager'
      );
    }
    if (!contents.includes('CallPushBridge.registerLifecycle(application)')) {
      if (contents.includes('StickerIntentHandler.handleIntent(this, intent)')) {
        contents = contents.replace(
          'StickerIntentHandler.handleIntent(this, intent)',
          'StickerIntentHandler.handleIntent(this, intent)\n    CallPushBridge.registerLifecycle(application)\n    CallPushBridge.attachMainActivity(this)\n    if (intent?.getStringExtra(CallPushBridge.EXTRA_CALL_ACTION) == "accept") {\n      CallPushBridge.setActivityShowWhenLocked(this, true)\n    }\n    CallPushBridge.markUiProcessCreated(this)\n    CallPushBridge.handleCallIntent(this, intent)'
        );
      } else {
        contents = contents.replace(
          'super.onCreate(null)',
          'super.onCreate(null)\n    CallPushBridge.registerLifecycle(application)\n    CallPushBridge.attachMainActivity(this)\n    if (intent?.getStringExtra(CallPushBridge.EXTRA_CALL_ACTION) == "accept") {\n      CallPushBridge.setActivityShowWhenLocked(this, true)\n    }\n    CallPushBridge.markUiProcessCreated(this)\n    CallPushBridge.handleCallIntent(this, intent)'
        );
      }
    } else if (!contents.includes('CallPushBridge.attachMainActivity(this)')) {
      contents = contents.replace(
        'CallPushBridge.registerLifecycle(application)',
        'CallPushBridge.registerLifecycle(application)\n    CallPushBridge.attachMainActivity(this)'
      );
    } else if (!contents.includes('CallPushBridge.markUiProcessCreated(this)')) {
      contents = contents.replace(
        'CallPushBridge.registerLifecycle(application)',
        'CallPushBridge.registerLifecycle(application)\n    CallPushBridge.markUiProcessCreated(this)'
      );
    }
    if (!contents.includes('WindowManager.LayoutParams.FLAG_SECURE')) {
      contents = contents.replace(
        'super.onCreate(null)',
        'super.onCreate(null)\n    window.setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE)\n    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {\n      setRecentsScreenshotEnabled(false)\n    }'
      );
    }
    if (!contents.includes('override fun onResume()')) {
      contents = contents.replace(
        'override fun getMainComponentName(): String = "main"',
        'override fun onResume() {\n    super.onResume()\n    CallPushBridge.attachMainActivity(this)\n  }\n\n  override fun getMainComponentName(): String = "main"'
      );
    }
    if (!contents.includes('CallPushBridge.handleAppCloseCleanup(')) {
      if (contents.includes('override fun onDestroy(')) {
        contents = contents.replace(
          /(override fun onDestroy\([^\)]*\)\s*\{)/,
          '$1\n    if (isFinishing && !isChangingConfigurations) {\n      CallPushBridge.handleAppCloseCleanup(applicationContext)\n    }'
        );
      } else {
        contents = contents.replace(
          'override fun getMainComponentName(): String = "main"',
          'override fun onDestroy() {\n    if (isFinishing && !isChangingConfigurations) {\n      CallPushBridge.handleAppCloseCleanup(applicationContext)\n    }\n    super.onDestroy()\n  }\n\n  override fun getMainComponentName(): String = "main"'
        );
      }
    }
    if (
      contents.includes('override fun invokeDefaultOnBackPressed()') &&
      !contents.match(/invokeDefaultOnBackPressed[\s\S]*?CallPushBridge\.handleAppCloseCleanup/)
    ) {
      contents = contents.replace(
        /(override fun invokeDefaultOnBackPressed\(\)\s*\{)/,
        '$1\n      CallPushBridge.handleAppCloseCleanup(applicationContext)'
      );
    }
    if (!contents.includes('override fun onNewIntent(')) {
      contents = contents.replace(
        'override fun getMainComponentName(): String = "main"',
        'override fun onNewIntent(intent: Intent) {\n    super.onNewIntent(intent)\n    setIntent(intent)\n    if (intent.getStringExtra(CallPushBridge.EXTRA_CALL_ACTION) == "accept") {\n      CallPushBridge.setActivityShowWhenLocked(this, true)\n    }\n    CallPushBridge.handleCallIntent(this, intent)\n  }\n\n  override fun getMainComponentName(): String = "main"'
      );
    } else if (!contents.match(/onNewIntent[\s\S]*?CallPushBridge\.handleCallIntent/)) {
      if (contents.match(/onNewIntent[\s\S]*?StickerIntentHandler\.handleIntent\(this, intent\)/)) {
        contents = contents.replace(
          /(override fun onNewIntent[\s\S]*?StickerIntentHandler\.handleIntent\(this, intent\))/,
          '$1\n    if (intent.getStringExtra(CallPushBridge.EXTRA_CALL_ACTION) == "accept") {\n      CallPushBridge.setActivityShowWhenLocked(this, true)\n    }\n    CallPushBridge.handleCallIntent(this, intent)'
        );
      } else {
        contents = contents.replace(
          /(override fun onNewIntent[\s\S]*?setIntent\(intent\))/,
          '$1\n    if (intent.getStringExtra(CallPushBridge.EXTRA_CALL_ACTION) == "accept") {\n      CallPushBridge.setActivityShowWhenLocked(this, true)\n    }\n    CallPushBridge.handleCallIntent(this, intent)'
        );
      }
    }
    cfg.modResults.contents = contents;
    return cfg;
  });

  return config;
};
