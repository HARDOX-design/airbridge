// Native Linux system tray helper for AirBridge.
// Uses dlopen at runtime for Ayatana AppIndicator3 / AppIndicator3 (StatusNotifierItem)
// with automatic fallback to GTK3 GtkStatusIcon. Zero compile-time GTK/AppIndicator deps.
// Build: gcc -O2 -Wall -Wextra -o airbridge-tray airbridge-tray.c -ldl -lpthread

#define _POSIX_C_SOURCE 200809L

#include <dlfcn.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define MAX_MENU_ITEMS 64
#define MAX_TEXT_LEN 256
#define MAX_ID_LEN 64

typedef int gboolean;
typedef unsigned int guint;
typedef unsigned long gulong;
typedef void *gpointer;
typedef void (*GCallback)(void);
typedef gboolean (*GSourceFunc)(gpointer data);

typedef struct {
  int is_separator;
  int is_checkbox;
  int enabled;
  int checked;
  char id[MAX_ID_LEN];
  char label[MAX_TEXT_LEN];
} TrayItem;

typedef struct {
  char tooltip[MAX_TEXT_LEN];
  int item_count;
  TrayItem items[MAX_MENU_ITEMS];
} TrayState;

// Dynamically resolved GTK3 / GLib / GObject / AppIndicator3 symbols
static gboolean (*fn_gtk_init_check)(int *argc, char ***argv) = NULL;
static void (*fn_gtk_main)(void) = NULL;
static void (*fn_gtk_main_quit)(void) = NULL;
static void *(*fn_gtk_menu_new)(void) = NULL;
static void *(*fn_gtk_menu_item_new_with_label)(const char *label) = NULL;
static void *(*fn_gtk_check_menu_item_new_with_label)(const char *label) = NULL;
static void (*fn_gtk_check_menu_item_set_active)(void *item, gboolean active) = NULL;
static void *(*fn_gtk_separator_menu_item_new)(void) = NULL;
static void (*fn_gtk_menu_shell_append)(void *menu_shell, void *child) = NULL;
static void (*fn_gtk_widget_set_sensitive)(void *widget, gboolean sensitive) = NULL;
static void (*fn_gtk_widget_show_all)(void *widget) = NULL;
static void (*fn_gtk_widget_destroy)(void *widget) = NULL;
static void (*fn_gtk_menu_popup_at_pointer)(void *menu, void *trigger_event) = NULL;
static void (*fn_gtk_menu_popup)(void *menu, void *ps, void *pmi, void *func,
                                 gpointer data, guint button, guint activate_time) = NULL;

static void *(*fn_gtk_status_icon_new_from_icon_name)(const char *icon_name) = NULL;
static void (*fn_gtk_status_icon_set_tooltip_text)(void *icon, const char *text) = NULL;
static void (*fn_gtk_status_icon_set_visible)(void *icon, gboolean visible) = NULL;

static gulong (*fn_g_signal_connect_data)(gpointer instance, const char *signal,
                                          GCallback handler, gpointer data,
                                          gpointer destroy_data, int flags) = NULL;
static guint (*fn_g_idle_add)(GSourceFunc function, gpointer data) = NULL;

// AppIndicator3 (StatusNotifierItem)
static void *(*fn_app_indicator_new)(const char *id, const char *icon_name, int category) = NULL;
static void (*fn_app_indicator_set_status)(void *indicator, int status) = NULL;
static void (*fn_app_indicator_set_menu)(void *indicator, void *menu) = NULL;
static void (*fn_app_indicator_set_title)(void *indicator, const char *title) = NULL;

static void *g_indicator = NULL;
static void *g_status_icon = NULL;
static void *g_current_menu = NULL;
static int g_rebuilding_menu = 0;

static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;
static TrayState g_state;
static char g_action_slots[MAX_MENU_ITEMS][MAX_ID_LEN];

static void emit_json_raw(const char *line) {
  fputs(line, stdout);
  fputc('\n', stdout);
  fflush(stdout);
}

static void emit_action(const char *action_id) {
  if (!action_id || !action_id[0]) return;
  printf("{\"type\":\"action\",\"id\":\"");
  for (const char *p = action_id; *p; p++) {
    if (*p == '"' || *p == '\\') putchar('\\');
    putchar(*p);
  }
  printf("\"}\n");
  fflush(stdout);
}

static const char *skip_ws(const char *p) {
  while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') p++;
  return p;
}

static const char *parse_json_string(const char *p, char *out, size_t out_size) {
  if (*p != '"') return NULL;
  p++;
  size_t idx = 0;
  while (*p && *p != '"') {
    char ch = *p++;
    if (ch == '\\' && *p) {
      char esc = *p++;
      switch (esc) {
        case '"': ch = '"'; break;
        case '\\': ch = '\\'; break;
        case '/': ch = '/'; break;
        case 'n': ch = '\n'; break;
        case 'r': ch = '\r'; break;
        case 't': ch = '\t'; break;
        default: ch = esc; break;
      }
    }
    if (out && idx + 1 < out_size) {
      out[idx++] = ch;
    }
  }
  if (out && out_size > 0) out[idx] = '\0';
  if (*p == '"') p++;
  return p;
}

static const char *skip_json_value(const char *p);

static const char *skip_json_object(const char *p) {
  if (*p != '{') return p;
  p++;
  int depth = 1;
  while (*p && depth > 0) {
    if (*p == '"') {
      p = parse_json_string(p, NULL, 0);
      if (!p) return NULL;
      continue;
    }
    if (*p == '{') depth++;
    else if (*p == '}') depth--;
    p++;
  }
  return p;
}

static const char *skip_json_array(const char *p) {
  if (*p != '[') return p;
  p++;
  int depth = 1;
  while (*p && depth > 0) {
    if (*p == '"') {
      p = parse_json_string(p, NULL, 0);
      if (!p) return NULL;
      continue;
    }
    if (*p == '[') depth++;
    else if (*p == ']') depth--;
    p++;
  }
  return p;
}

static const char *skip_json_value(const char *p) {
  p = skip_ws(p);
  if (*p == '"') return parse_json_string(p, NULL, 0);
  if (*p == '{') return skip_json_object(p);
  if (*p == '[') return skip_json_array(p);
  while (*p && *p != ',' && *p != '}' && *p != ']' && *p != ' ' && *p != '\t') {
    p++;
  }
  return p;
}

static const char *parse_item_object(const char *p, TrayItem *item) {
  memset(item, 0, sizeof(*item));
  item->enabled = 1;
  if (*p != '{') return NULL;
  p++;
  while (*p) {
    p = skip_ws(p);
    if (*p == '}') return p + 1;
    if (*p == ',') { p++; continue; }
    char key[64] = {0};
    p = parse_json_string(p, key, sizeof(key));
    if (!p) return NULL;
    p = skip_ws(p);
    if (*p != ':') return NULL;
    p = skip_ws(p + 1);

    if (strcmp(key, "type") == 0) {
      char val[32] = {0};
      p = parse_json_string(p, val, sizeof(val));
      if (!p) return NULL;
      if (strcmp(val, "separator") == 0) item->is_separator = 1;
      else if (strcmp(val, "checkbox") == 0) item->is_checkbox = 1;
    } else if (strcmp(key, "id") == 0) {
      p = parse_json_string(p, item->id, sizeof(item->id));
      if (!p) return NULL;
    } else if (strcmp(key, "label") == 0) {
      p = parse_json_string(p, item->label, sizeof(item->label));
      if (!p) return NULL;
    } else if (strcmp(key, "enabled") == 0) {
      item->enabled = (strncmp(p, "true", 4) == 0) ? 1 : 0;
      p = skip_json_value(p);
    } else if (strcmp(key, "checked") == 0) {
      item->checked = (strncmp(p, "true", 4) == 0) ? 1 : 0;
      p = skip_json_value(p);
    } else {
      p = skip_json_value(p);
    }
    if (!p) return NULL;
  }
  return p;
}

static int parse_command(const char *line, TrayState *next, char *cmd_type, size_t cmd_type_size) {
  memset(next, 0, sizeof(*next));
  cmd_type[0] = '\0';
  const char *p = skip_ws(line);
  if (*p != '{') return 0;
  p++;
  while (*p) {
    p = skip_ws(p);
    if (*p == '}') return 1;
    if (*p == ',') { p++; continue; }
    char key[64] = {0};
    p = parse_json_string(p, key, sizeof(key));
    if (!p) return 0;
    p = skip_ws(p);
    if (*p != ':') return 0;
    p = skip_ws(p + 1);

    if (strcmp(key, "type") == 0) {
      p = parse_json_string(p, cmd_type, cmd_type_size);
    } else if (strcmp(key, "tooltip") == 0) {
      p = parse_json_string(p, next->tooltip, sizeof(next->tooltip));
    } else if (strcmp(key, "items") == 0 && *p == '[') {
      p++;
      while (*p) {
        p = skip_ws(p);
        if (*p == ']') { p++; break; }
        if (*p == ',') { p++; continue; }
        if (*p == '{' && next->item_count < MAX_MENU_ITEMS) {
          p = parse_item_object(p, &next->items[next->item_count]);
          if (!p) return 0;
          next->item_count++;
        } else {
          p = skip_json_value(p);
          if (!p) return 0;
        }
      }
    } else {
      p = skip_json_value(p);
    }
    if (!p) return 0;
  }
  return 1;
}

static void on_menu_item_activate(void *widget, gpointer user_data) {
  (void)widget;
  if (g_rebuilding_menu) return;
  const char *action_id = (const char *)user_data;
  if (action_id && action_id[0]) {
    emit_action(action_id);
  }
}

static void on_status_icon_activate(void *status_icon, gpointer user_data) {
  (void)status_icon;
  (void)user_data;
  emit_action("open_dashboard");
}

static void on_status_icon_popup(void *status_icon, guint button, guint activate_time, gpointer user_data) {
  (void)status_icon;
  (void)user_data;
  if (!g_current_menu) return;
  if (fn_gtk_menu_popup_at_pointer) {
    fn_gtk_menu_popup_at_pointer(g_current_menu, NULL);
  } else if (fn_gtk_menu_popup) {
    fn_gtk_menu_popup(g_current_menu, NULL, NULL, NULL, NULL, button, activate_time);
  }
}

static gboolean apply_update_idle(gpointer data) {
  (void)data;
  TrayState snapshot;
  pthread_mutex_lock(&g_lock);
  snapshot = g_state;
  pthread_mutex_unlock(&g_lock);

  g_rebuilding_menu = 1;
  void *next_menu = fn_gtk_menu_new();
  for (int i = 0; i < snapshot.item_count; i++) {
    TrayItem *item = &snapshot.items[i];
    void *widget = NULL;
    if (item->is_separator) {
      widget = fn_gtk_separator_menu_item_new();
    } else if (item->is_checkbox) {
      widget = fn_gtk_check_menu_item_new_with_label(item->label);
      if (widget) {
        fn_gtk_check_menu_item_set_active(widget, item->checked ? 1 : 0);
      }
    } else {
      widget = fn_gtk_menu_item_new_with_label(item->label);
    }

    if (!widget) continue;

    if (!item->is_separator) {
      fn_gtk_widget_set_sensitive(widget, item->enabled ? 1 : 0);
      if (item->enabled && item->id[0]) {
        strncpy(g_action_slots[i], item->id, MAX_ID_LEN - 1);
        g_action_slots[i][MAX_ID_LEN - 1] = '\0';
        const char *sig = item->is_checkbox ? "toggled" : "activate";
        fn_g_signal_connect_data(
            widget, sig, (GCallback)on_menu_item_activate,
            (gpointer)g_action_slots[i], NULL, 0);
      }
    }
    fn_gtk_menu_shell_append(next_menu, widget);
  }
  fn_gtk_widget_show_all(next_menu);
  g_rebuilding_menu = 0;

  void *old_menu = g_current_menu;
  g_current_menu = next_menu;

  const char *tooltip = snapshot.tooltip[0] ? snapshot.tooltip : "AirBridge";
  if (g_indicator) {
    fn_app_indicator_set_menu(g_indicator, g_current_menu);
    if (fn_app_indicator_set_title) {
      fn_app_indicator_set_title(g_indicator, tooltip);
    }
  } else if (g_status_icon && fn_gtk_status_icon_set_tooltip_text) {
    fn_gtk_status_icon_set_tooltip_text(g_status_icon, tooltip);
  }

  if (old_menu && fn_gtk_widget_destroy) {
    fn_gtk_widget_destroy(old_menu);
  }
  return 0; // G_SOURCE_REMOVE
}

static gboolean quit_idle(gpointer data) {
  (void)data;
  if (g_indicator && fn_app_indicator_set_status) {
    fn_app_indicator_set_status(g_indicator, 0); // APP_INDICATOR_STATUS_PASSIVE
  }
  if (g_status_icon && fn_gtk_status_icon_set_visible) {
    fn_gtk_status_icon_set_visible(g_status_icon, 0);
  }
  if (fn_gtk_main_quit) {
    fn_gtk_main_quit();
  }
  return 0;
}

static void *stdin_reader_thread(void *arg) {
  (void)arg;
  char line[16384];
  while (fgets(line, sizeof(line), stdin) != NULL) {
    TrayState next;
    char cmd_type[32];
    if (!parse_command(line, &next, cmd_type, sizeof(cmd_type))) {
      continue;
    }
    if (strcmp(cmd_type, "quit") == 0) {
      fn_g_idle_add(quit_idle, NULL);
      return NULL;
    }
    if (strcmp(cmd_type, "update") == 0) {
      pthread_mutex_lock(&g_lock);
      g_state = next;
      pthread_mutex_unlock(&g_lock);
      fn_g_idle_add(apply_update_idle, NULL);
    }
  }
  fn_g_idle_add(quit_idle, NULL);
  return NULL;
}

static int load_gtk_and_glib(void) {
  void *gtk = dlopen("libgtk-3.so.0", RTLD_LAZY | RTLD_GLOBAL);
  if (!gtk) return 0;
  void *gobj = dlopen("libgobject-2.0.so.0", RTLD_LAZY | RTLD_GLOBAL);
  void *glib = dlopen("libglib-2.0.so.0", RTLD_LAZY | RTLD_GLOBAL);
  if (!gobj || !glib) return 0;

  *(void **)(&fn_gtk_init_check) = dlsym(gtk, "gtk_init_check");
  *(void **)(&fn_gtk_main) = dlsym(gtk, "gtk_main");
  *(void **)(&fn_gtk_main_quit) = dlsym(gtk, "gtk_main_quit");
  *(void **)(&fn_gtk_menu_new) = dlsym(gtk, "gtk_menu_new");
  *(void **)(&fn_gtk_menu_item_new_with_label) = dlsym(gtk, "gtk_menu_item_new_with_label");
  *(void **)(&fn_gtk_check_menu_item_new_with_label) = dlsym(gtk, "gtk_check_menu_item_new_with_label");
  *(void **)(&fn_gtk_check_menu_item_set_active) = dlsym(gtk, "gtk_check_menu_item_set_active");
  *(void **)(&fn_gtk_separator_menu_item_new) = dlsym(gtk, "gtk_separator_menu_item_new");
  *(void **)(&fn_gtk_menu_shell_append) = dlsym(gtk, "gtk_menu_shell_append");
  *(void **)(&fn_gtk_widget_set_sensitive) = dlsym(gtk, "gtk_widget_set_sensitive");
  *(void **)(&fn_gtk_widget_show_all) = dlsym(gtk, "gtk_widget_show_all");
  *(void **)(&fn_gtk_widget_destroy) = dlsym(gtk, "gtk_widget_destroy");
  *(void **)(&fn_gtk_menu_popup_at_pointer) = dlsym(gtk, "gtk_menu_popup_at_pointer");
  *(void **)(&fn_gtk_menu_popup) = dlsym(gtk, "gtk_menu_popup");

  *(void **)(&fn_gtk_status_icon_new_from_icon_name) = dlsym(gtk, "gtk_status_icon_new_from_icon_name");
  *(void **)(&fn_gtk_status_icon_set_tooltip_text) = dlsym(gtk, "gtk_status_icon_set_tooltip_text");
  *(void **)(&fn_gtk_status_icon_set_visible) = dlsym(gtk, "gtk_status_icon_set_visible");

  *(void **)(&fn_g_signal_connect_data) = dlsym(gobj, "g_signal_connect_data");
  *(void **)(&fn_g_idle_add) = dlsym(glib, "g_idle_add");

  return fn_gtk_init_check && fn_gtk_main && fn_gtk_main_quit &&
         fn_gtk_menu_new && fn_gtk_menu_item_new_with_label &&
         fn_gtk_check_menu_item_new_with_label && fn_gtk_check_menu_item_set_active &&
         fn_gtk_separator_menu_item_new && fn_gtk_menu_shell_append &&
         fn_gtk_widget_set_sensitive && fn_gtk_widget_show_all &&
         fn_g_signal_connect_data && fn_g_idle_add;
}

static int load_appindicator(void) {
  void *ai = dlopen("libayatana-appindicator3.so.1", RTLD_LAZY);
  if (!ai) {
    ai = dlopen("libappindicator3.so.1", RTLD_LAZY);
  }
  if (!ai) return 0;

  *(void **)(&fn_app_indicator_new) = dlsym(ai, "app_indicator_new");
  *(void **)(&fn_app_indicator_set_status) = dlsym(ai, "app_indicator_set_status");
  *(void **)(&fn_app_indicator_set_menu) = dlsym(ai, "app_indicator_set_menu");
  *(void **)(&fn_app_indicator_set_title) = dlsym(ai, "app_indicator_set_title");

  return fn_app_indicator_new && fn_app_indicator_set_status && fn_app_indicator_set_menu;
}

int main(int argc, char **argv) {
  const char *display = getenv("DISPLAY");
  const char *wayland = getenv("WAYLAND_DISPLAY");
  if ((!display || !display[0]) && (!wayland || !wayland[0])) {
    emit_json_raw("{\"type\":\"unavailable\",\"reason\":\"No DISPLAY or WAYLAND_DISPLAY\"}");
    return 0;
  }

  if (!load_gtk_and_glib()) {
    emit_json_raw("{\"type\":\"unavailable\",\"reason\":\"GTK3 runtime library not available\"}");
    return 0;
  }

  if (!fn_gtk_init_check(&argc, &argv)) {
    emit_json_raw("{\"type\":\"unavailable\",\"reason\":\"gtk_init_check failed\"}");
    return 0;
  }

  memset(&g_state, 0, sizeof(g_state));
  strncpy(g_state.tooltip, "AirBridge", sizeof(g_state.tooltip) - 1);

  const char *backend = NULL;
  if (load_appindicator()) {
    // Category 0 = APP_INDICATOR_CATEGORY_APPLICATION_STATUS, Status 1 = ACTIVE
    g_indicator = fn_app_indicator_new("airbridge-tray", "network-transmit-receive", 0);
    if (g_indicator) {
      fn_app_indicator_set_status(g_indicator, 1);
      if (fn_app_indicator_set_title) {
        fn_app_indicator_set_title(g_indicator, "AirBridge");
      }
      g_current_menu = fn_gtk_menu_new();
      fn_gtk_widget_show_all(g_current_menu);
      fn_app_indicator_set_menu(g_indicator, g_current_menu);
      backend = "appindicator";
    }
  }

  if (!backend && fn_gtk_status_icon_new_from_icon_name) {
    g_status_icon = fn_gtk_status_icon_new_from_icon_name("network-transmit-receive");
    if (g_status_icon) {
      if (fn_gtk_status_icon_set_tooltip_text) {
        fn_gtk_status_icon_set_tooltip_text(g_status_icon, "AirBridge");
      }
      if (fn_gtk_status_icon_set_visible) {
        fn_gtk_status_icon_set_visible(g_status_icon, 1);
      }
      fn_g_signal_connect_data(
          g_status_icon, "activate", (GCallback)on_status_icon_activate, NULL, NULL, 0);
      fn_g_signal_connect_data(
          g_status_icon, "popup-menu", (GCallback)on_status_icon_popup, NULL, NULL, 0);
      backend = "gtk_status_icon";
    }
  }

  if (!backend) {
    emit_json_raw("{\"type\":\"unavailable\",\"reason\":\"No Linux tray backend available\"}");
    return 0;
  }

  printf("{\"type\":\"ready\",\"backend\":\"%s\"}\n", backend);
  fflush(stdout);

  pthread_t reader;
  if (pthread_create(&reader, NULL, stdin_reader_thread, NULL) != 0) {
    emit_json_raw("{\"type\":\"unavailable\",\"reason\":\"Failed to start stdin reader\"}");
    return 0;
  }

  fn_gtk_main();
  pthread_detach(reader);
  return 0;
}
