package cn.questionbank.mobile;

import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;

import androidx.core.content.ContextCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "Overlay")
public class OverlayPlugin extends Plugin {
    static final String PREFS_NAME = "question_bank_overlay";
    static final String KEY_API_BASE = "api_base";
    static final String KEY_API_TOKEN = "api_token";

    @PluginMethod
    public void getStatus(PluginCall call) {
        call.resolve(createStatus());
    }

    @PluginMethod
    public void configure(PluginCall call) {
        String apiBase = String.valueOf(call.getString("apiBase", "")).trim().replaceAll("/+$", "");
        String apiToken = String.valueOf(call.getString("apiToken", "")).trim();
        getContext()
            .getSharedPreferences(PREFS_NAME, android.content.Context.MODE_PRIVATE)
            .edit()
            .putString(KEY_API_BASE, apiBase)
            .putString(KEY_API_TOKEN, apiToken)
            .apply();
        call.resolve(createStatus());
    }

    @PluginMethod
    public void requestPermission(PluginCall call) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(getContext())) {
            Intent intent = new Intent(
                Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                Uri.parse("package:" + getContext().getPackageName())
            );
            getActivity().startActivity(intent);
        }
        call.resolve(createStatus());
    }

    @PluginMethod
    public void start(PluginCall call) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(getContext())) {
            JSObject result = createStatus();
            result.put("needsPermission", true);
            call.resolve(result);
            return;
        }
        ContextCompat.startForegroundService(getContext(), new Intent(getContext(), OverlayService.class));
        JSObject result = createStatus();
        result.put("running", true);
        call.resolve(result);
    }

    @PluginMethod
    public void stop(PluginCall call) {
        getContext().stopService(new Intent(getContext(), OverlayService.class));
        JSObject result = createStatus();
        result.put("running", false);
        call.resolve(result);
    }

    private JSObject createStatus() {
        JSObject result = new JSObject();
        result.put(
            "permissionGranted",
            Build.VERSION.SDK_INT < Build.VERSION_CODES.M || Settings.canDrawOverlays(getContext())
        );
        result.put("running", OverlayService.isRunning());
        String apiBase = getContext()
            .getSharedPreferences(PREFS_NAME, android.content.Context.MODE_PRIVATE)
            .getString(KEY_API_BASE, "");
        result.put("configured", apiBase != null && !apiBase.trim().isEmpty());
		result.put("apiBase", apiBase == null ? "" : apiBase);
        return result;
    }
}
