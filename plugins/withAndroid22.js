const fs = require('fs');
const path = require('path');
const { withDangerousMod, withSettingsGradle, withAppBuildGradle, withProjectBuildGradle, withGradleProperties } = require('@expo/config-plugins');

// Rebuild RN and Hermes for API 22 instead of overriding prebuilt API 23 libraries.
module.exports = function withAndroid22(config) {
  config = withDangerousMod(config, ['android', async (config) => {
    const root = config.modRequest.projectRoot;
    const rn = path.dirname(require.resolve('react-native/package.json', { paths: [root] }));
    const reanimatedCmake = path.join(root, 'node_modules/react-native-reanimated/android/CMakeLists.txt');
    const reanimatedSource = fs.readFileSync(reanimatedCmake, 'utf8');
    if (!reanimatedSource.includes('-Wno-error=vla-cxx-extension')) {
      fs.writeFileSync(reanimatedCmake, reanimatedSource + '\n# NDK 27 diagnostics for this older Reanimated release.\ntarget_compile_options(reanimated PRIVATE -Wno-error=vla-cxx-extension -Wno-error=deprecated-this-capture)\n');
    }
    const dependencyUtils = path.join(root, 'node_modules/@react-native/gradle-plugin/src/main/kotlin/com/facebook/react/utils/DependencyUtils.kt');
    let dependencySource = fs.readFileSync(dependencyUtils, 'utf8');
    dependencySource = dependencySource.replace('    if (versionString.isBlank()) return', '    if (versionString.isBlank() || project.findProperty("android.minSdkVersion")?.toString() == "22") return');
    fs.writeFileSync(dependencyUtils, dependencySource);
    // npm omits directories named build, including this framework source package.
    const buildConfigDir = path.join(rn, 'ReactAndroid/src/main/java/com/facebook/react/common/build');
    fs.mkdirSync(buildConfigDir, { recursive: true });
    fs.writeFileSync(path.join(buildConfigDir, 'ReactBuildConfig.java'), `package com.facebook.react.common.build;\npublic final class ReactBuildConfig {\n  private ReactBuildConfig() {}\n  public static final boolean DEBUG = com.facebook.react.BuildConfig.DEBUG;\n  public static final boolean IS_INTERNAL_BUILD = com.facebook.react.BuildConfig.IS_INTERNAL_BUILD;\n}\n`);
    const edit = (relative, transform) => {
      const file = path.join(rn, relative);
      const before = fs.readFileSync(file, 'utf8');
      const after = transform(before);
      if (before !== after) fs.writeFileSync(file, after);
    };
    edit('gradle/libs.versions.toml', text => text.replace('minSdk = "23"', 'minSdk = "22"').replace('ndkVersion = "26.1.10909125"', 'ndkVersion = "27.0.12077973"'));
    edit('ReactAndroid/src/main/AndroidManifest.xml', text => text.replace('android:minSdkVersion="23"', 'android:minSdkVersion="22"'));
    // This compatibility build targets TVs. Older MiTV firmware reports an undefined UI mode,
    // which disables React Native's TV focus event subscriptions and selects the tablet layout.
    edit('ReactAndroid/src/main/java/com/facebook/react/modules/systeminfo/AndroidInfoModule.java', text => text
      .replace('constants.put("uiMode", uiMode());', 'constants.put("uiMode", "tv"); // Android 5.1 TV compatibility build'));
    edit('ReactAndroid/gradle.properties', text => text.replace('react.internal.publishingGroup=io.github.react-native-tvos', 'react.internal.publishingGroup=com.facebook.react'));
    edit('ReactAndroid/src/main/jni/react/jni/MethodInvoker.cpp', text => text
      .replace(/#include "MethodInvoker.h"(?!\n#include <vector>)/, '#include "MethodInvoker.h"\n#include <vector>')
      .replace('jvalue args[argCount];', 'std::vector<jvalue> args(argCount);')
      .replace('      args,', '      args.begin(),')
      .replaceAll('method_, args)', 'method_, args.data())'));
    edit('settings.gradle.kts', text => text.includes('includeBuild("../@react-native/gradle-plugin")') ? text : text.replace('pluginManagement {', 'pluginManagement {\n  includeBuild("../@react-native/gradle-plugin")'));
    const javaRoot = 'ReactAndroid/src/main/java/com/facebook/react/views/';
    edit(javaRoot + 'textinput/ReactEditText.java', text => text.replace(
      /^    setCustomInsertionActionModeCallback\(customActionModeCallback\);$/m,
      '    if (android.os.Build.VERSION.SDK_INT >= 23) {\n      setCustomInsertionActionModeCallback(customActionModeCallback);\n    }'));
    for (const relative of ['text/ReactTextView.java', 'textinput/ReactEditText.java', 'textinput/ReactTextInputShadowNode.java', 'textinput/ReactTextInputLocalData.java', 'text/ReactTextAnchorViewManager.java']) {
      edit(javaRoot + relative, text => {
        if (text.includes('// API 22 text compatibility')) return text;
        text = text.replace(/^(\s*)([\w.]*set(?:BreakStrategy|HyphenationFrequency)\([^;]+;)/gm, '$1if (android.os.Build.VERSION.SDK_INT >= 23) { $2 }');
        text = text.replace(/if \((getBreakStrategy\(\)|editText.getBreakStrategy\(\)) !=/g, 'if (android.os.Build.VERSION.SDK_INT >= 23 && $1 !=');
        text = text.replace('mBreakStrategy = editText.getBreakStrategy();', 'mBreakStrategy = android.os.Build.VERSION.SDK_INT >= 23 ? editText.getBreakStrategy() : 0;');
        return '// API 22 text compatibility\n' + text;
      });
    }
    for (const relative of ['text/ReactTextShadowNode.java', 'text/TextLayoutManager.java', 'text/TextLayoutManagerMapBuffer.java']) {
      edit(javaRoot + relative, text => {
        if (text.includes('// API 22 layout fallback')) return text;
        const shadow = relative.endsWith('ReactTextShadowNode.java');
        const paint = shadow ? 'textPaint' : 'sTextPaintInstance';
        const pad = shadow ? 'mIncludeFontPadding' : 'includeFontPadding';
        const align = shadow ? 'alignment' : 'Layout.Alignment.ALIGN_NORMAL';
        const marker = '    if (boring == null\n        && (unconstrainedWidth';
        const fallback = `    // API 22 layout fallback: StaticLayout.Builder was added in Android 6.\n    if (Build.VERSION.SDK_INT < 23) {\n      int legacyWidth = unconstrainedWidth ? (int) Math.ceil(Layout.getDesiredWidth(text, ${paint})) : (int) width;\n      return new StaticLayout(text, ${paint}, Math.max(1, legacyWidth), ${align}, 1.f, 0.f, ${pad});\n    }\n\n`;
        if (!text.includes(marker)) throw new Error('Cannot locate text layout compatibility insertion: ' + relative);
        return text.replace(marker, fallback + marker);
      });
    }
    // The TV fork's npm package has no react-native-core directory; use its pinned Hermes revision.
    edit('ReactAndroid/hermes-engine/build.gradle.kts', text => text
      .replace('"../../node_modules/react-native-core/sdks/.hermesversion"', '"sdks/.hermesversion"')
      .replace('https://github.com/facebook/hermes/tarball/', 'https://github.com/react-native-tvos/hermes/tarball/')
      .replace(/hermesVersionFile\.readText\(\)(?!\.trim\(\))/, 'hermesVersionFile.readText().trim()')
      .replace('this.path.startsWith("facebook-hermes-")', 'this.path.contains("/")'));
    edit('ReactAndroid/src/main/java/com/facebook/react/modules/permissions/PermissionsModule.java', text => {
      if (text.includes('androidx.core.content.ContextCompat.checkSelfPermission')) return text;
      text = text.replaceAll('context.checkSelfPermission(permission)', 'androidx.core.content.ContextCompat.checkSelfPermission(context, permission)');
      text = text.replaceAll('context.checkSelfPermission(perm)', 'androidx.core.content.ContextCompat.checkSelfPermission(context, perm)');
      const rationale = '    try {\n      promise.resolve(\n          getPermissionAwareActivity().shouldShowRequestPermissionRationale(permission));';
      text = text.replace(rationale, '    if (android.os.Build.VERSION.SDK_INT < 23) {\n      promise.resolve(false);\n      return;\n    }\n' + rationale);
      const request = '    try {\n      PermissionAwareActivity activity = getPermissionAwareActivity();';
      text = text.replace(request, '    if (android.os.Build.VERSION.SDK_INT < 23) {\n      promise.resolve(DENIED);\n      return;\n    }\n\n' + request);
      const multiple = '      } else {\n        permissionsToCheck.add(perm);';
      text = text.replace(multiple, '      } else if (android.os.Build.VERSION.SDK_INT < 23) {\n        grantedPermissions.putString(perm, DENIED);\n        checkedPermissionsCount++;\n' + multiple);
      return text;
    });
    return config;
  }]);
  config = withSettingsGradle(config, config => {
    config.modResults.contents = config.modResults.contents.replace("    dependencySubstitution {\n        substitute(module('com.facebook.react:react-android'))", "    dependencySubstitution {\n        substitute(module('com.facebook.react:react-native')).using(project(':packages:react-native:ReactAndroid'))\n        substitute(module('com.facebook.react:hermes-engine')).using(project(':packages:react-native:ReactAndroid:hermes-engine'))\n        substitute(module('com.facebook.react:react-android'))");
    const marker = '// Android 5.1: build native dependencies for API 22.';
    if (!config.modResults.contents.includes(marker)) {
      config.modResults.contents += `\n${marker}\nincludeBuild('../node_modules/react-native') {\n    dependencySubstitution {\n        substitute(module('com.facebook.react:react-android')).using(project(':packages:react-native:ReactAndroid'))\n        substitute(module('io.github.react-native-tvos:react-android')).using(project(':packages:react-native:ReactAndroid'))\n        substitute(module('com.facebook.react:hermes-android')).using(project(':packages:react-native:ReactAndroid:hermes-engine'))\n        substitute(module('io.github.react-native-tvos:hermes-android')).using(project(':packages:react-native:ReactAndroid:hermes-engine'))\n    }\n}\n`;
    }
    return config;
  });
  config = withProjectBuildGradle(config, config => {
    config.modResults.contents = config.modResults.contents.replace('ndkVersion = "26.1.10909125"', 'ndkVersion = "27.0.12077973"');
    const marker = '// Substitute TV Maven coordinates after the React plugin rewrites dependencies.';
    if (!config.modResults.contents.includes(marker)) {
      // Source substitutions are supplied by settings.gradle, without Maven coordinate rewriting.
    }
    const previous = config.modResults.contents.indexOf(marker);
    if (previous >= 0) config.modResults.contents = config.modResults.contents.slice(0, previous);
    return config;
  });
  config = withAppBuildGradle(config, config => {
    const signing = `        release {\n            storeFile file('/Users/jash/keystores/easyssr-release.jks')\n            storePassword System.getenv('EASYSSR_KEYSTORE_PASSWORD')\n            keyAlias System.getenv('EASYSSR_KEY_ALIAS')\n            keyPassword System.getenv('EASYSSR_KEY_PASSWORD')\n            enableV1Signing true\n            enableV2Signing true\n        }\n`;
    if (!config.modResults.contents.includes("System.getenv('EASYSSR_KEYSTORE_PASSWORD')")) {
      config.modResults.contents = config.modResults.contents.replace('    signingConfigs {\n', '    signingConfigs {\n' + signing);
      config.modResults.contents = config.modResults.contents.replace('            signingConfig signingConfigs.debug\n            shrinkResources', '            signingConfig signingConfigs.release\n            shrinkResources');
    }
    return config;
  });
  return withGradleProperties(config, config => {
    const values = { reactNativeArchitectures: 'armeabi-v7a', 'expo.useLegacyPackaging': 'true' };
    for (const [key, value] of Object.entries(values)) {
      config.modResults = config.modResults.filter(item => item.key !== key);
      config.modResults.push({ type: 'property', key, value });
    }
    return config;
  });
};
