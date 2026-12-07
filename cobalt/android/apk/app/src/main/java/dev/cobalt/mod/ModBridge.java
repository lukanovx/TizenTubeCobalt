// Copyright 2026 The Cobalt Authors. All Rights Reserved.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

package dev.cobalt.mod;

import static dev.cobalt.util.Log.TAG;

import android.app.PictureInPictureParams;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.hardware.display.DisplayManager;
import android.os.Build;
import android.util.LruCache;
import android.util.Rational;
import android.view.Surface;
import dev.cobalt.coat.CobaltActivity;
import dev.cobalt.coat.javabridge.CobaltJavaScriptAndroidObject;
import dev.cobalt.coat.javabridge.CobaltJavaScriptInterface;
import dev.cobalt.util.Log;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Native Java-to-JS bridge for AdBlock/SponsorBlock/playback enhancements.
 * Exposed to JavaScript as {@code window.CobaltModBridge} via Cobalt's built-in
 * {@link CobaltJavaScriptAndroidObject} mechanism — requiring zero Blink/Mojo/JNI patches.
 */
public class ModBridge implements CobaltJavaScriptAndroidObject {
  private static final String PREFS_NAME = "cobalt_mod_prefs";
  private static final String KEY_SETTINGS = "settings_json";
  private static final String SPONSORBLOCK_API = "https://sponsor.ajay.app/api/skipSegments/";
  private static final int CONNECT_TIMEOUT_MS = 4000;
  private static final int READ_TIMEOUT_MS = 5000;
  private static final int CACHE_MAX_ENTRIES = 128;
  private static final int MAX_SETTINGS_JSON_LENGTH = 16 * 1024;
  private static final Pattern VIDEO_ID_PATTERN = Pattern.compile("^[a-zA-Z0-9_-]{11}$");
  private static final Set<String> ALLOWED_CATEGORIES =
      Set.of(
          "sponsor",
          "selfpromo",
          "intro",
          "outro",
          "interaction",
          "preview",
          "filler",
          "music_offtopic",
          "poi_highlight");

  private final CobaltActivity mActivity;
  private final Context mAppContext;
  private final SharedPreferences mPrefs;
  private final LruCache<String, String> mSponsorCache = new LruCache<>(CACHE_MAX_ENTRIES);
  private final ExecutorService mExecutor =
      Executors.newFixedThreadPool(
          2,
          r -> {
            Thread t = new Thread(r, "CobaltModBridge");
            t.setDaemon(true);
            return t;
          });
  private volatile boolean mDestroyed;

  public ModBridge(CobaltActivity activity) {
    mActivity = activity;
    mAppContext = activity.getApplicationContext();
    mPrefs = mAppContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
  }

  public void destroy() {
    mDestroyed = true;
    mExecutor.shutdownNow();
  }

  @Override
  public String getJavaScriptInterfaceName() {
    return "CobaltModBridge";
  }

  @CobaltJavaScriptInterface
  public String getSettingsJson() {
    return mPrefs.getString(KEY_SETTINGS, "{}");
  }

  @CobaltJavaScriptInterface
  public void saveSettingsJson(String json) {
    if (json == null || json.isEmpty() || json.length() > MAX_SETTINGS_JSON_LENGTH) {
      return;
    }
    try {
      // Reject anything that isn't a JSON object so a bad write can't brick settings load.
      new JSONObject(json);
    } catch (Exception e) {
      Log.w(TAG, "ModBridge: rejecting invalid settings JSON: %s", e);
      return;
    }
    mPrefs.edit().putString(KEY_SETTINGS, json).apply();
  }

  @CobaltJavaScriptInterface
  public String getAppInfoJson() {
    try {
      String version = "unknown";
      try {
        PackageInfo info =
            mAppContext.getPackageManager().getPackageInfo(mAppContext.getPackageName(), 0);
        if (info.versionName != null) {
          version = info.versionName;
        }
      } catch (PackageManager.NameNotFoundException ignored) {
      }
      JSONObject obj = new JSONObject();
      obj.put("version", version);
      obj.put("abi", Build.SUPPORTED_ABIS.length > 0 ? Build.SUPPORTED_ABIS[0] : "unknown");
      obj.put("model", Build.MODEL != null ? Build.MODEL : "unknown");
      obj.put("sdkInt", Build.VERSION.SDK_INT);
      return obj.toString();
    } catch (Exception e) {
      return "{}";
    }
  }

  /**
   * Asynchronously fetches SponsorBlock segments for {@code videoId} off the renderer thread and
   * delivers the result to {@code window.__cobaltModReceiveSB(videoId, segments)}.
   */
  @CobaltJavaScriptInterface
  public void fetchSponsorBlock(String videoId, String categoriesJson) {
    if (mDestroyed || videoId == null || !VIDEO_ID_PATTERN.matcher(videoId).matches()) {
      return;
    }
    String normalizedCategories = normalizeCategoriesJson(categoriesJson);
    if (normalizedCategories == null) {
      return;
    }
    String cacheKey = videoId + "|" + normalizedCategories;
    String cached = mSponsorCache.get(cacheKey);
    if (cached != null) {
      deliverSponsorSegments(videoId, cached);
      return;
    }

    try {
      mExecutor.execute(
          () -> {
            if (mDestroyed) {
              return;
            }
            String segmentsJson = "[]";
            HttpURLConnection conn = null;
            try {
              String hashPrefix = sha256Prefix4(videoId);
              String encodedCats = URLEncoder.encode(normalizedCategories, "UTF-8");
              URL url = new URL(SPONSORBLOCK_API + hashPrefix + "?categories=" + encodedCats);
              conn = (HttpURLConnection) url.openConnection();
              conn.setRequestMethod("GET");
              conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
              conn.setReadTimeout(READ_TIMEOUT_MS);
              conn.setRequestProperty("Accept", "application/json");

              int code = conn.getResponseCode();
              if (code == HttpURLConnection.HTTP_OK) {
                StringBuilder sb = new StringBuilder();
                try (BufferedReader reader =
                    new BufferedReader(
                        new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
                  String line;
                  while ((line = reader.readLine()) != null) {
                    sb.append(line);
                  }
                }
                JSONArray results = new JSONArray(sb.toString());
                for (int i = 0; i < results.length(); i++) {
                  JSONObject entry = results.optJSONObject(i);
                  if (entry != null && videoId.equals(entry.optString("videoID"))) {
                    JSONArray segs = entry.optJSONArray("segments");
                    if (segs != null) {
                      segmentsJson = segs.toString();
                    }
                    break;
                  }
                }
                mSponsorCache.put(cacheKey, segmentsJson);
              } else if (code == HttpURLConnection.HTTP_NOT_FOUND) {
                mSponsorCache.put(cacheKey, segmentsJson);
              } else {
                Log.w(TAG, "ModBridge: SponsorBlock HTTP %d for %s (not caching)", code, videoId);
              }
            } catch (Exception e) {
              Log.w(TAG, "ModBridge: SponsorBlock fetch failed for %s: %s", videoId, e);
            } finally {
              if (conn != null) {
                conn.disconnect();
              }
            }
            deliverSponsorSegments(videoId, segmentsJson);
          });
    } catch (RejectedExecutionException ignored) {
      // Executor was shut down concurrently by destroy().
    }
  }

  private static String normalizeCategoriesJson(String categoriesJson) {
    Set<String> valid = new HashSet<>();
    if (categoriesJson != null && !categoriesJson.isEmpty()) {
      try {
        JSONArray arr = new JSONArray(categoriesJson);
        for (int i = 0; i < arr.length(); i++) {
          String cat = arr.optString(i, "");
          if (ALLOWED_CATEGORIES.contains(cat)) {
            valid.add(cat);
          }
        }
      } catch (Exception ignored) {
      }
    }
    if (valid.isEmpty()) {
      return null;
    }
    List<String> sorted = new ArrayList<>(valid);
    Collections.sort(sorted);
    return new JSONArray(sorted).toString();
  }

  @CobaltJavaScriptInterface
  public void setFrameRate(float frameRate) {
    if (mDestroyed || Build.VERSION.SDK_INT < 30) {
      return;
    }
    if (!Float.isFinite(frameRate) || frameRate < 0f) {
      return;
    }
    int strategy = 0;
    if (Build.VERSION.SDK_INT >= 31) {
      DisplayManager displayManager =
          (DisplayManager) mAppContext.getSystemService(Context.DISPLAY_SERVICE);
      if (displayManager != null) {
        int pref = displayManager.getMatchContentFrameRateUserPreference();
        if (pref == DisplayManager.MATCH_CONTENT_FRAMERATE_NEVER && frameRate > 0f) {
          return;
        }
        if (frameRate == 0f) {
          strategy = Surface.CHANGE_FRAME_RATE_ALWAYS;
        } else if (pref == DisplayManager.MATCH_CONTENT_FRAMERATE_SEAMLESSS_ONLY) {
          strategy = Surface.CHANGE_FRAME_RATE_ONLY_IF_SEAMLESS;
        } else {
          strategy = Surface.CHANGE_FRAME_RATE_ALWAYS;
        }
      } else {
        strategy = Surface.CHANGE_FRAME_RATE_ALWAYS;
      }
    }
    mActivity.setFrameRate(frameRate, strategy);
  }

  @CobaltJavaScriptInterface
  public void enterPip() {
    if (mDestroyed || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
      return;
    }
    if (!mAppContext
        .getPackageManager()
        .hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)) {
      return;
    }
    mActivity.runOnUiThread(
        () -> {
          if (mDestroyed) {
            return;
          }
          try {
            PictureInPictureParams params =
                new PictureInPictureParams.Builder()
                    .setAspectRatio(new Rational(16, 9))
                    .build();
            mActivity.enterPictureInPictureMode(params);
          } catch (Exception e) {
            Log.w(TAG, "ModBridge: enterPip failed: %s", e);
          }
        });
  }

  private void deliverSponsorSegments(String videoId, String segmentsJson) {
    if (mDestroyed) {
      return;
    }
    String js =
        "if (window.__cobaltModReceiveSB) { window.__cobaltModReceiveSB("
            + JSONObject.quote(videoId)
            + ", "
            + segmentsJson
            + "); }";
    mActivity.evaluateJavaScript(js);
  }

  private static String sha256Prefix4(String input) throws Exception {
    MessageDigest md = MessageDigest.getInstance("SHA-256");
    byte[] digest = md.digest(input.getBytes(StandardCharsets.UTF_8));
    return String.format(Locale.US, "%02x%02x", digest[0] & 0xff, digest[1] & 0xff);
  }
}
