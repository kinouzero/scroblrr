package dev.streamrr.collector;

import android.app.Activity;
import android.app.NotificationManager;
import android.content.ComponentName;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Bundle;
import android.provider.Settings;
import android.text.InputType;
import android.view.View;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

public final class SettingsActivity extends Activity {
    static final String PREFERENCES = "collector";
    static final String SERVER = "server";
    static final String TOKEN = "token";
    static final String DELIVERY = "delivery";
    private EditText server;
    private EditText key;
    private TextView status;
    private Button disconnect;
    private final SharedPreferences.OnSharedPreferenceChangeListener deliveryStatus = (preferences, name) -> {
        if (DELIVERY.equals(name)) updateStatus();
    };

    @Override public void onCreate(Bundle saved) {
        super.onCreate(saved);
        SharedPreferences preferences = getSharedPreferences(PREFERENCES, MODE_PRIVATE);
        ScrollView scroll = new ScrollView(this);
        LinearLayout form = new LinearLayout(this);
        form.setOrientation(LinearLayout.VERTICAL);
        int padding = Math.round(24 * getResources().getDisplayMetrics().density);
        form.setPadding(padding, padding, padding, padding);
        scroll.setFitsSystemWindows(true);
        scroll.addView(form);

        TextView heading = new TextView(this);
        heading.setText(R.string.collector_title);
        heading.setTextSize(26);
        form.addView(heading);
        server = input(form, R.string.server_address, InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        server.setText(preferences.getString(SERVER, ""));
        key = input(form, R.string.collector_key, InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        key.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        key.setText(preferences.getString(TOKEN, ""));

        Button save = new Button(this);
        save.setText(R.string.save_settings);
        save.setOnClickListener(v -> {
            String address = server.getText().toString().trim();
            String token = key.getText().toString().trim();
            if (CollectorConfig.from(address, token) == null) {
                status.setText(R.string.invalid_settings);
                return;
            }
            preferences.edit().putString(SERVER, address).putString(TOKEN, token).remove(DELIVERY).apply();
            updateStatus();
        });
        form.addView(save);

        Button access = new Button(this);
        access.setText(R.string.allow_media_sessions);
        access.setOnClickListener(v -> {
            Intent intent = new Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS);
            try {
                startActivity(intent);
            } catch (android.content.ActivityNotFoundException unsupported) {
                status.setText(R.string.settings_unavailable);
            }
        });
        form.addView(access);
        disconnect = new Button(this);
        disconnect.setText(R.string.disconnect);
        disconnect.setOnClickListener(v -> {
            preferences.edit().remove(SERVER).remove(TOKEN).remove(DELIVERY).apply();
            server.setText("");
            key.setText("");
            updateStatus();
        });
        form.addView(disconnect);
        status = new TextView(this);
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        form.addView(status);
        setContentView(scroll);
    }

    @Override public void onResume() {
        super.onResume();
        updateStatus();
    }

    @Override public void onStart() {
        super.onStart();
        getSharedPreferences(PREFERENCES, MODE_PRIVATE).registerOnSharedPreferenceChangeListener(deliveryStatus);
    }

    @Override public void onStop() {
        getSharedPreferences(PREFERENCES, MODE_PRIVATE).unregisterOnSharedPreferenceChangeListener(deliveryStatus);
        super.onStop();
    }

    private EditText input(LinearLayout form, int label, int type) {
        EditText field = new EditText(this);
        field.setId(View.generateViewId());
        field.setSingleLine(true);
        field.setInputType(type);
        field.setSaveEnabled(false);
        TextView caption = new TextView(this);
        caption.setText(label);
        caption.setLabelFor(field.getId());
        form.addView(caption);
        form.addView(field);
        return field;
    }

    private void updateStatus() {
        SharedPreferences preferences = getSharedPreferences(PREFERENCES, MODE_PRIVATE);
        boolean configured = CollectorConfig.from(preferences.getString(SERVER, ""), preferences.getString(TOKEN, "")) != null;
        boolean allowed = getSystemService(NotificationManager.class)
                .isNotificationListenerAccessGranted(new ComponentName(this, PlaybackCollector.class));
        disconnect.setVisibility(configured ? View.VISIBLE : View.GONE);
        if (!configured) status.setText(R.string.configuration_needed);
        else if (!allowed) status.setText(R.string.permission_needed);
        else status.setText(switch (preferences.getString(DELIVERY, "")) {
            case "accepted" -> R.string.delivery_accepted;
            case "unavailable" -> R.string.delivery_unavailable;
            default -> R.string.waiting_for_playback;
        });
    }
}
