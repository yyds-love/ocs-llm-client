package cn.questionbank.mobile;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.text.InputType;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowManager;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.SeekBar;
import android.widget.TextView;

import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class OverlayService extends Service {
    private static final String CHANNEL_ID = "question_search_overlay";
    private static final int NOTIFICATION_ID = 32145;
    private static final int BUBBLE_SIZE_DP = 58;
    private static final int PANEL_MIN_OPACITY = 65;
    private static final int PANEL_DEFAULT_OPACITY = 92;
    private static final String KEY_PANEL_OPACITY = "panel_opacity";
    private static volatile boolean running = false;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
	private final ExecutorService networkExecutor = Executors.newFixedThreadPool(2);

    private WindowManager windowManager;
    private View overlayView;
    private WindowManager.LayoutParams windowParams;
    private int bubbleX = -1;
    private int bubbleY = -1;
    private int searchGeneration = 0;
    private int panelOpacity = PANEL_DEFAULT_OPACITY;
	private TextView statusView;
	private TextView serverView;
	private TextView resultView;
	private TextView searchButton;
	private TextView previousResultButton;
	private TextView nextResultButton;
	private TextView resultCounter;
	private List<SearchItem> searchItems = Collections.emptyList();
	private int selectedSearchResult = 0;

    public static boolean isRunning() {
        return running;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        running = true;
        windowManager = (WindowManager) getSystemService(WINDOW_SERVICE);
        createNotificationChannel();
        startForeground(NOTIFICATION_ID, createNotification());
        showBubble();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        return START_STICKY;
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onDestroy() {
        running = false;
        searchGeneration += 1;
        removeOverlay();
        networkExecutor.shutdownNow();
        super.onDestroy();
    }

    private void showBubble() {
        removeOverlay();
        int size = dp(BUBBLE_SIZE_DP);
        int screenWidth = getResources().getDisplayMetrics().widthPixels;
        int screenHeight = getResources().getDisplayMetrics().heightPixels;
        if (bubbleX < 0) bubbleX = screenWidth - size - dp(14);
        if (bubbleY < 0) bubbleY = screenHeight / 2;

        windowParams = new WindowManager.LayoutParams(
            size,
            size,
            overlayWindowType(),
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT
        );
        windowParams.gravity = Gravity.TOP | Gravity.START;
        windowParams.x = clamp(bubbleX, 0, Math.max(0, screenWidth - size));
        windowParams.y = clamp(bubbleY, 0, Math.max(0, screenHeight - size));

        FrameLayout container = new FrameLayout(this);
        container.setBackground(createBackground(Color.rgb(10, 21, 48), dp(29), Color.rgb(125, 216, 239), dp(2)));
        container.setElevation(dp(10));

        ImageView icon = new ImageView(this);
        icon.setImageResource(R.mipmap.ic_launcher);
        int padding = dp(7);
        icon.setPadding(padding, padding, padding, padding);
        container.addView(icon, new FrameLayout.LayoutParams(size, size));
        container.setOnTouchListener(new OverlayDragListener(true));

        overlayView = container;
        windowManager.addView(overlayView, windowParams);
    }

    private void showSearchPanel() {
        bubbleX = windowParams.x;
        bubbleY = windowParams.y;
        removeOverlay();
        searchGeneration += 1;

        int screenWidth = getResources().getDisplayMetrics().widthPixels;
        int screenHeight = getResources().getDisplayMetrics().heightPixels;
        SharedPreferences overlayPreferences = getSharedPreferences(OverlayPlugin.PREFS_NAME, MODE_PRIVATE);
        panelOpacity = clamp(
            overlayPreferences.getInt(KEY_PANEL_OPACITY, PANEL_DEFAULT_OPACITY),
            PANEL_MIN_OPACITY,
            100
        );
        int width = Math.min(dp(332), screenWidth - dp(24));

        windowParams = new WindowManager.LayoutParams(
            width,
            WindowManager.LayoutParams.WRAP_CONTENT,
            overlayWindowType(),
            WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT
        );
        windowParams.gravity = Gravity.TOP | Gravity.START;
        windowParams.x = clamp(bubbleX, dp(12), Math.max(dp(12), screenWidth - width - dp(12)));
		windowParams.y = clamp(bubbleY, dp(24), Math.max(dp(24), screenHeight - dp(390)));
        windowParams.softInputMode = WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE;
        windowParams.alpha = panelOpacity / 100f;

        LinearLayout panel = new LinearLayout(this);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setBackground(createBackground(Color.rgb(250, 251, 252), dp(8), Color.rgb(181, 192, 202), dp(1)));
        panel.setElevation(dp(12));
        panel.setClipToOutline(true);

        LinearLayout header = new LinearLayout(this);
        header.setGravity(Gravity.CENTER_VERTICAL);
        header.setPadding(dp(14), dp(7), dp(7), dp(7));
        header.setBackgroundColor(Color.rgb(22, 27, 34));
        header.setOnTouchListener(new OverlayDragListener(false));

        TextView title = new TextView(this);
        title.setText("悬浮搜题");
        title.setTextColor(Color.WHITE);
        title.setTextSize(15);
        title.setTypeface(title.getTypeface(), android.graphics.Typeface.BOLD);
        header.addView(title, new LinearLayout.LayoutParams(0, dp(36), 1));

		TextView openApp = createHeaderAction("主应用", dp(52));
		TextView paste = createHeaderAction("粘贴", dp(48));
		TextView close = createHeaderAction("×", dp(36));
		header.addView(openApp);
		header.addView(paste);
        header.addView(close);
        panel.addView(header, new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(52)));

        LinearLayout content = new LinearLayout(this);
        content.setOrientation(LinearLayout.VERTICAL);
        content.setPadding(dp(12), dp(12), dp(12), dp(11));

        LinearLayout inputRow = new LinearLayout(this);
        inputRow.setGravity(Gravity.CENTER_VERTICAL);

        EditText input = new EditText(this);
        input.setSingleLine(true);
        input.setTextSize(14);
        input.setTextColor(Color.rgb(24, 32, 51));
        input.setHintTextColor(Color.rgb(125, 136, 151));
        input.setHint("输入或粘贴题目关键词");
        input.setInputType(InputType.TYPE_CLASS_TEXT);
        input.setImeOptions(EditorInfo.IME_ACTION_SEARCH);
        input.setPadding(dp(12), 0, dp(12), 0);
        input.setBackground(createBackground(Color.WHITE, dp(6), Color.rgb(194, 204, 212), dp(1)));
        LinearLayout.LayoutParams inputParams = new LinearLayout.LayoutParams(0, dp(44), 1);
        inputParams.setMarginEnd(dp(8));
        inputRow.addView(input, inputParams);

        searchButton = createActionButton("搜索", Color.rgb(14, 128, 136));
        inputRow.addView(searchButton, new LinearLayout.LayoutParams(dp(64), dp(44)));
        content.addView(inputRow);

        LinearLayout opacityRow = new LinearLayout(this);
        opacityRow.setGravity(Gravity.CENTER_VERTICAL);
        opacityRow.setPadding(dp(2), dp(5), dp(2), dp(1));

        TextView opacityLabel = new TextView(this);
        opacityLabel.setText("窗体透明度");
        opacityLabel.setTextColor(Color.rgb(86, 96, 106));
        opacityLabel.setTextSize(11);
        opacityLabel.setGravity(Gravity.CENTER_VERTICAL);
        opacityRow.addView(opacityLabel, new LinearLayout.LayoutParams(dp(70), dp(30)));

        SeekBar opacitySlider = new SeekBar(this);
        opacitySlider.setMax(100 - PANEL_MIN_OPACITY);
        opacitySlider.setProgress(panelOpacity - PANEL_MIN_OPACITY);
        opacitySlider.setProgressTintList(ColorStateList.valueOf(Color.rgb(14, 128, 136)));
        opacitySlider.setThumbTintList(ColorStateList.valueOf(Color.rgb(14, 128, 136)));
        opacitySlider.setPadding(0, 0, 0, 0);
        opacityRow.addView(opacitySlider, new LinearLayout.LayoutParams(0, dp(30), 1));

        TextView opacityValue = new TextView(this);
        opacityValue.setText(panelOpacity + "%");
        opacityValue.setTextColor(Color.rgb(48, 58, 68));
        opacityValue.setTextSize(11);
        opacityValue.setGravity(Gravity.END | Gravity.CENTER_VERTICAL);
        opacityRow.addView(opacityValue, new LinearLayout.LayoutParams(dp(42), dp(30)));
        content.addView(opacityRow);

		serverView = new TextView(this);
		serverView.setText("服务地址 · 读取中");
		serverView.setTextColor(Color.rgb(48, 58, 68));
		serverView.setTextSize(11);
		serverView.setTypeface(serverView.getTypeface(), android.graphics.Typeface.BOLD);
		serverView.setPadding(dp(2), dp(4), dp(2), dp(1));
		content.addView(serverView);

		statusView = new TextView(this);
		statusView.setText("正在检查服务器连接…");
		statusView.setTextColor(Color.rgb(86, 96, 106));
		statusView.setTextSize(11);
		statusView.setPadding(dp(2), dp(1), dp(2), dp(6));
        content.addView(statusView);

        ScrollView scrollView = new ScrollView(this);
        scrollView.setFillViewport(true);
        scrollView.setBackground(createBackground(Color.WHITE, dp(6), Color.rgb(211, 219, 226), dp(1)));

        resultView = new TextView(this);
        resultView.setText("等待查询");
        resultView.setTextColor(Color.rgb(52, 64, 82));
        resultView.setTextSize(13);
        resultView.setLineSpacing(dp(3), 1);
        resultView.setPadding(dp(12), dp(12), dp(12), dp(12));
        resultView.setTextIsSelectable(true);
        scrollView.addView(resultView, new ScrollView.LayoutParams(
            ScrollView.LayoutParams.MATCH_PARENT,
            ScrollView.LayoutParams.WRAP_CONTENT
        ));
		content.addView(scrollView, new LinearLayout.LayoutParams(
			LinearLayout.LayoutParams.MATCH_PARENT,
			dp(140)
		));

		LinearLayout resultNavigation = new LinearLayout(this);
		resultNavigation.setGravity(Gravity.CENTER_VERTICAL);
		resultNavigation.setPadding(0, dp(6), 0, 0);
		previousResultButton = createResultNavigationButton("‹");
		nextResultButton = createResultNavigationButton("›");
		resultCounter = new TextView(this);
		resultCounter.setText("0 / 0");
		resultCounter.setTextColor(Color.rgb(86, 96, 106));
		resultCounter.setTextSize(11);
		resultCounter.setGravity(Gravity.CENTER);
		resultNavigation.addView(previousResultButton, new LinearLayout.LayoutParams(dp(42), dp(34)));
		resultNavigation.addView(resultCounter, new LinearLayout.LayoutParams(0, dp(34), 1));
		resultNavigation.addView(nextResultButton, new LinearLayout.LayoutParams(dp(42), dp(34)));
		resultNavigation.setVisibility(View.GONE);
		resultNavigation.setTag("result_navigation");
		content.addView(resultNavigation);

        panel.addView(content);
        overlayView = panel;
        windowManager.addView(overlayView, windowParams);

        opacitySlider.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            @Override
            public void onProgressChanged(SeekBar seekBar, int progress, boolean fromUser) {
                updatePanelOpacity(PANEL_MIN_OPACITY + progress, opacityValue);
            }

            @Override
            public void onStartTrackingTouch(SeekBar seekBar) {
            }

            @Override
            public void onStopTrackingTouch(SeekBar seekBar) {
                overlayPreferences.edit().putInt(KEY_PANEL_OPACITY, panelOpacity).apply();
            }
        });
		close.setOnClickListener((view) -> closeSearchPanel());
		openApp.setOnClickListener((view) -> openMainApplication());
		paste.setOnClickListener((view) -> pasteFromClipboard(input));
		searchButton.setOnClickListener((view) -> executeSearch(input));
		previousResultButton.setOnClickListener((view) -> showAdjacentResult(-1));
		nextResultButton.setOnClickListener((view) -> showAdjacentResult(1));
        input.setOnEditorActionListener((view, actionId, event) -> {
            if (actionId == EditorInfo.IME_ACTION_SEARCH) {
                executeSearch(input);
                return true;
            }
            return false;
        });

        input.requestFocus();
		mainHandler.postDelayed(() -> {
            InputMethodManager keyboard = (InputMethodManager) getSystemService(INPUT_METHOD_SERVICE);
            keyboard.showSoftInput(input, InputMethodManager.SHOW_IMPLICIT);
		}, 180);
		checkServerHealth();
	}

    private void updatePanelOpacity(int opacity, TextView opacityValue) {
        panelOpacity = clamp(opacity, PANEL_MIN_OPACITY, 100);
        opacityValue.setText(panelOpacity + "%");
        if (windowParams == null || overlayView == null) return;
        windowParams.alpha = panelOpacity / 100f;
        windowManager.updateViewLayout(overlayView, windowParams);
    }

    private void closeSearchPanel() {
        searchGeneration += 1;
        hideKeyboard();
        if (windowParams != null) {
            int size = dp(BUBBLE_SIZE_DP);
            int screenWidth = getResources().getDisplayMetrics().widthPixels;
            int panelWidth = overlayView == null ? dp(332) : overlayView.getWidth();
            bubbleX = clamp(windowParams.x + panelWidth - size, 0, Math.max(0, screenWidth - size));
            bubbleY = windowParams.y;
        }
		statusView = null;
		serverView = null;
		resultView = null;
		searchButton = null;
		previousResultButton = null;
		nextResultButton = null;
		resultCounter = null;
		searchItems = Collections.emptyList();
		showBubble();
	}

	private void checkServerHealth() {
		SharedPreferences preferences = getSharedPreferences(OverlayPlugin.PREFS_NAME, MODE_PRIVATE);
		String apiBase = preferences.getString(OverlayPlugin.KEY_API_BASE, "");
		String apiToken = preferences.getString(OverlayPlugin.KEY_API_TOKEN, "");
		if (apiBase == null || apiBase.trim().isEmpty()) {
			serverView.setText("服务地址 · 未配置");
			serverView.setTextColor(Color.rgb(193, 61, 67));
			statusView.setText("服务器未配置");
			resultView.setText("请打开主应用，在右上角连接设置中填写服务器地址。");
			return;
		}

		serverView.setText("服务地址 · " + formatServerHost(apiBase));
		serverView.setTextColor(Color.rgb(48, 58, 68));
		int generation = searchGeneration;
		networkExecutor.execute(() -> {
			HealthResult health = loadRemoteHealth(apiBase, apiToken);
			mainHandler.post(() -> {
				if (generation != searchGeneration || serverView == null || statusView == null) return;
				serverView.setTextColor(health.online ? Color.rgb(19, 133, 100) : Color.rgb(193, 61, 67));
				statusView.setText(health.status);
				if (!health.detail.isEmpty() && resultView != null && "等待查询".contentEquals(resultView.getText())) {
					resultView.setText(health.detail);
				}
			});
		});
	}

	private HealthResult loadRemoteHealth(String apiBase, String apiToken) {
		HttpURLConnection connection = null;
		try {
			String normalizedBase = apiBase.trim().replaceAll("/+$", "");
			connection = (HttpURLConnection) new URL(normalizedBase + "/health").openConnection();
			connection.setRequestMethod("GET");
			connection.setConnectTimeout(8000);
			connection.setReadTimeout(12000);
			connection.setRequestProperty("Accept", "application/json");
			if (apiToken != null && !apiToken.trim().isEmpty()) {
				connection.setRequestProperty("Authorization", "Bearer " + apiToken.trim());
			}
			int responseCode = connection.getResponseCode();
			String body = readResponse(connection, responseCode);
			if (responseCode < 200 || responseCode >= 300) {
				return new HealthResult(false, "连接失败 · HTTP " + responseCode, "请检查服务器地址、Token 和反向代理。");
			}
			JSONObject data = body.isEmpty() ? new JSONObject() : new JSONObject(body);
			JSONObject capabilities = data.optJSONObject("capabilities");
			boolean currentVersion = capabilities != null && capabilities.optBoolean("importReviewResults", false);
			int questions = data.optInt("questions", 0);
			if (!currentVersion) {
				return new HealthResult(true, "服务器在线 · 版本需更新", "当前服务端缺少新版导入确认能力，请部署最新版服务端。");
			}
			return new HealthResult(true, "服务器在线 · " + questions + " 道题", "");
		} catch (Exception error) {
			String message = error.getMessage();
			return new HealthResult(false, "服务器连接失败", message == null || message.trim().isEmpty() ? "无法连接服务器。" : message);
		} finally {
			if (connection != null) connection.disconnect();
		}
	}

    private void executeSearch(EditText input) {
        String query = input.getText().toString().trim();
        if (query.isEmpty()) {
            statusView.setText("请输入题目关键词");
            resultView.setText("可以输入题目，也可以点击右上角“粘贴”。");
            return;
        }

        SharedPreferences preferences = getSharedPreferences(OverlayPlugin.PREFS_NAME, MODE_PRIVATE);
        String apiBase = preferences.getString(OverlayPlugin.KEY_API_BASE, "");
        String apiToken = preferences.getString(OverlayPlugin.KEY_API_TOKEN, "");
        if (apiBase == null || apiBase.trim().isEmpty()) {
            statusView.setText("服务器未配置");
            resultView.setText("请先打开题库助手，在右上角连接设置中填写服务器地址。");
            return;
        }

		hideKeyboard();
		int generation = ++searchGeneration;
		searchItems = Collections.emptyList();
		setResultNavigationVisible(false);
		setSearching(true);
        statusView.setText("正在查询服务器题库…");
        resultView.setText("请稍候");

        networkExecutor.execute(() -> {
            SearchResult result = searchRemote(apiBase, apiToken, query);
            mainHandler.post(() -> {
                if (generation != searchGeneration || statusView == null || resultView == null) return;
                setSearching(false);
				applySearchResult(result);
			});
		});
	}

	private void applySearchResult(SearchResult result) {
		statusView.setText(result.status);
		searchItems = result.items;
		selectedSearchResult = 0;
		if (searchItems.isEmpty()) {
			setResultNavigationVisible(false);
			resultView.setText(result.message);
			return;
		}
		setResultNavigationVisible(true);
		renderSelectedSearchResult();
	}

	private void showAdjacentResult(int direction) {
		if (searchItems.isEmpty()) return;
		selectedSearchResult = clamp(selectedSearchResult + direction, 0, searchItems.size() - 1);
		renderSelectedSearchResult();
	}

	private void renderSelectedSearchResult() {
		if (searchItems.isEmpty() || resultView == null) return;
		SearchItem item = searchItems.get(selectedSearchResult);
		StringBuilder output = new StringBuilder(item.question);
		output.append("\n\n答案：").append(item.answer);
		if (item.score >= 0) output.append("\n匹配：").append(Math.round(item.score * 100)).append("%");
		if (!item.explanation.isEmpty()) output.append("\n\n解析：").append(item.explanation);
		resultView.setText(output.toString());
		resultCounter.setText((selectedSearchResult + 1) + " / " + searchItems.size());
		statusView.setText("找到 " + searchItems.size() + " 条匹配 · 第 " + (selectedSearchResult + 1) + " 条");
		setNavigationButtonState(previousResultButton, selectedSearchResult > 0);
		setNavigationButtonState(nextResultButton, selectedSearchResult < searchItems.size() - 1);
	}

	private void setResultNavigationVisible(boolean visible) {
		if (resultCounter == null) return;
		View navigation = (View) resultCounter.getParent();
		navigation.setVisibility(visible ? View.VISIBLE : View.GONE);
	}

	private void setNavigationButtonState(TextView button, boolean enabled) {
		button.setEnabled(enabled);
		button.setAlpha(enabled ? 1f : 0.35f);
	}

    private SearchResult searchRemote(String apiBase, String apiToken, String query) {
        HttpURLConnection connection = null;
        try {
            String normalizedBase = apiBase.trim().replaceAll("/+$", "");
            String encoded = URLEncoder.encode(query, StandardCharsets.UTF_8.name());
            URL url = new URL(normalizedBase + "/api/questions/search?q=" + encoded + "&limit=5");
            connection = (HttpURLConnection) url.openConnection();
            connection.setRequestMethod("GET");
            connection.setConnectTimeout(12000);
            connection.setReadTimeout(30000);
            connection.setRequestProperty("Accept", "application/json");
            if (apiToken != null && !apiToken.trim().isEmpty()) {
                connection.setRequestProperty("Authorization", "Bearer " + apiToken.trim());
            }

            int responseCode = connection.getResponseCode();
            String body = readResponse(connection, responseCode);
            JSONObject data = body.isEmpty() ? new JSONObject() : new JSONObject(body);
            if (responseCode < 200 || responseCode >= 300) {
                String message = data.optString("error", "服务器请求失败：" + responseCode);
				return new SearchResult("查询失败", message, Collections.emptyList());
            }

            JSONArray items = data.optJSONArray("items");
            if (items == null || items.length() == 0) {
				return new SearchResult("没有匹配结果", "服务器题库中没有找到相似题目。", Collections.emptyList());
			}

			List<SearchItem> results = new ArrayList<>();
			int count = Math.min(5, items.length());
			for (int index = 0; index < count; index += 1) {
				JSONObject item = items.optJSONObject(index);
				if (item == null) continue;
				results.add(new SearchItem(
					item.optString("question", "未命名题目"),
					formatAnswer(item),
					item.optDouble("score", -1),
					item.optString("explanation", "").trim()
				));
			}
			return new SearchResult("找到 " + results.size() + " 条匹配", "", results);
		} catch (Exception error) {
			String message = error.getMessage();
			return new SearchResult("查询失败", message == null || message.trim().isEmpty() ? "无法连接服务器" : message, Collections.emptyList());
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private String formatAnswer(JSONObject item) {
        String answer = item.optString("answer", "").trim();
        if (answer.isEmpty()) return "待确认";
        JSONArray options = item.optJSONArray("options");
        if (options == null || options.length() == 0) return answer;

        String compact = answer.replaceAll("[\\s,，、;；|]+", "").toUpperCase(java.util.Locale.ROOT);
        if (!compact.matches("[A-Z]+")) return answer;

        StringBuilder selected = new StringBuilder();
        for (int index = 0; index < compact.length(); index += 1) {
            int optionIndex = compact.charAt(index) - 'A';
            if (optionIndex < 0 || optionIndex >= options.length()) return answer;
            String option = options.optString(optionIndex, "").trim();
            if (option.isEmpty()) return answer;
            if (selected.length() > 0) selected.append("；");
            selected.append(compact.charAt(index)).append(". ").append(option);
        }
        return selected.length() > 0 ? answer + " · " + selected : answer;
    }

    private String readResponse(HttpURLConnection connection, int responseCode) throws Exception {
        InputStream stream = responseCode >= 200 && responseCode < 400
            ? connection.getInputStream()
            : connection.getErrorStream();
        if (stream == null) return "";
        StringBuilder output = new StringBuilder();
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8))) {
            String line;
            while ((line = reader.readLine()) != null) output.append(line);
        }
        return output.toString();
    }

    private void pasteFromClipboard(EditText input) {
        ClipboardManager clipboard = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
        if (!clipboard.hasPrimaryClip()) {
            statusView.setText("剪贴板为空");
            return;
        }
        ClipData clip = clipboard.getPrimaryClip();
        if (clip == null || clip.getItemCount() == 0) return;
        CharSequence value = clip.getItemAt(0).coerceToText(this);
        input.setText(value == null ? "" : value.toString().trim());
        input.setSelection(input.length());
    }

    private void setSearching(boolean searching) {
        if (searchButton == null) return;
        searchButton.setEnabled(!searching);
        searchButton.setAlpha(searching ? 0.55f : 1f);
        searchButton.setText(searching ? "查询中" : "搜索");
    }

    private void hideKeyboard() {
        if (overlayView == null) return;
        InputMethodManager keyboard = (InputMethodManager) getSystemService(INPUT_METHOD_SERVICE);
        keyboard.hideSoftInputFromWindow(overlayView.getWindowToken(), 0);
    }

    private void removeOverlay() {
        if (windowManager == null || overlayView == null) return;
        try {
            windowManager.removeView(overlayView);
        } catch (IllegalArgumentException ignored) {
            // The system may already have removed the overlay.
        }
        overlayView = null;
    }

    private int overlayWindowType() {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
            ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
            : WindowManager.LayoutParams.TYPE_PHONE;
    }

    private TextView createHeaderAction(String text, int width) {
        TextView action = new TextView(this);
        action.setText(text);
        action.setTextColor(Color.WHITE);
        action.setTextSize(text.equals("×") ? 25 : 12);
        action.setGravity(Gravity.CENTER);
        action.setBackground(createBackground(Color.rgb(48, 58, 70), dp(6), Color.TRANSPARENT, 0));
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(width, dp(36));
        params.setMarginStart(dp(6));
        action.setLayoutParams(params);
        return action;
    }

	private TextView createActionButton(String text, int color) {
        TextView action = new TextView(this);
        action.setText(text);
        action.setTextColor(Color.WHITE);
        action.setTextSize(13);
        action.setTypeface(action.getTypeface(), android.graphics.Typeface.BOLD);
        action.setGravity(Gravity.CENTER);
        action.setBackground(createBackground(color, dp(7), Color.TRANSPARENT, 0));
		return action;
	}

	private TextView createResultNavigationButton(String text) {
		TextView action = new TextView(this);
		action.setText(text);
		action.setTextColor(Color.rgb(24, 32, 51));
		action.setTextSize(25);
		action.setGravity(Gravity.CENTER);
		action.setBackground(createBackground(Color.WHITE, dp(6), Color.rgb(194, 204, 212), dp(1)));
		return action;
	}

	private void openMainApplication() {
		Intent launchIntent = getPackageManager().getLaunchIntentForPackage(getPackageName());
		if (launchIntent == null) return;
		launchIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
		closeSearchPanel();
		startActivity(launchIntent);
	}

	private String formatServerHost(String apiBase) {
		try {
			URL url = new URL(apiBase.trim());
			int port = url.getPort();
			return port > 0 ? url.getHost() + ":" + port : url.getHost();
		} catch (Exception ignored) {
			return apiBase.trim();
		}
	}

    private GradientDrawable createBackground(int color, int radius, int strokeColor, int strokeWidth) {
        GradientDrawable background = new GradientDrawable();
        background.setShape(GradientDrawable.RECTANGLE);
        background.setColor(color);
        background.setCornerRadius(radius);
        if (strokeWidth > 0) background.setStroke(strokeWidth, strokeColor);
        return background;
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationChannel channel = new NotificationChannel(
            CHANNEL_ID,
            "悬浮搜题",
            NotificationManager.IMPORTANCE_LOW
        );
        channel.setDescription("保持悬浮搜题窗口运行");
        getSystemService(NotificationManager.class).createNotificationChannel(channel);
    }

    private android.app.Notification createNotification() {
        Intent launchIntent = getPackageManager().getLaunchIntentForPackage(getPackageName());
        PendingIntent pendingIntent = PendingIntent.getActivity(
            this,
            0,
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        return new NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle("悬浮搜题已开启")
            .setContentText("点击悬浮球可直接查询服务器题库")
            .setContentIntent(pendingIntent)
            .setOngoing(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build();
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private int clamp(int value, int minimum, int maximum) {
        return Math.min(maximum, Math.max(minimum, value));
    }

    private class OverlayDragListener implements View.OnTouchListener {
        private final boolean openOnTap;
        private int initialX;
        private int initialY;
        private float initialTouchX;
        private float initialTouchY;
        private long downAt;

        OverlayDragListener(boolean openOnTap) {
            this.openOnTap = openOnTap;
        }

        @Override
        public boolean onTouch(View view, MotionEvent event) {
            switch (event.getAction()) {
                case MotionEvent.ACTION_DOWN:
                    initialX = windowParams.x;
                    initialY = windowParams.y;
                    initialTouchX = event.getRawX();
                    initialTouchY = event.getRawY();
                    downAt = System.currentTimeMillis();
                    return true;
                case MotionEvent.ACTION_MOVE:
                    int viewWidth = overlayView == null ? dp(BUBBLE_SIZE_DP) : Math.max(dp(BUBBLE_SIZE_DP), overlayView.getWidth());
                    int viewHeight = overlayView == null ? dp(BUBBLE_SIZE_DP) : Math.max(dp(BUBBLE_SIZE_DP), overlayView.getHeight());
                    int maxX = Math.max(0, getResources().getDisplayMetrics().widthPixels - viewWidth);
                    int maxY = Math.max(0, getResources().getDisplayMetrics().heightPixels - viewHeight);
                    windowParams.x = clamp(initialX + Math.round(event.getRawX() - initialTouchX), 0, maxX);
                    windowParams.y = clamp(initialY + Math.round(event.getRawY() - initialTouchY), 0, maxY);
                    windowManager.updateViewLayout(overlayView, windowParams);
                    return true;
                case MotionEvent.ACTION_UP:
                    float distance = Math.abs(event.getRawX() - initialTouchX) + Math.abs(event.getRawY() - initialTouchY);
                    if (openOnTap && distance < dp(8) && System.currentTimeMillis() - downAt < 500) {
                        showSearchPanel();
                    }
                    return true;
                default:
                    return false;
            }
        }
    }

	private static class SearchResult {
		final String status;
		final String message;
		final List<SearchItem> items;

		SearchResult(String status, String message, List<SearchItem> items) {
			this.status = status;
			this.message = message;
			this.items = items;
		}
	}

	private static class SearchItem {
		final String question;
		final String answer;
		final double score;
		final String explanation;

		SearchItem(String question, String answer, double score, String explanation) {
			this.question = question;
			this.answer = answer;
			this.score = score;
			this.explanation = explanation;
		}
	}

	private static class HealthResult {
		final boolean online;
		final String status;
		final String detail;

		HealthResult(boolean online, String status, String detail) {
			this.online = online;
			this.status = status;
			this.detail = detail;
		}
	}
}
