// Native Linux system tray helper for AirBridge.
// Uses dlopen at runtime for Ayatana AppIndicator3 / AppIndicator3 (StatusNotifierItem)
// with automatic fallback to GTK3 GtkStatusIcon. Zero compile-time GTK/AppIndicator deps.
// Build: gcc -O2 -Wall -Wextra -o airbridge-tray airbridge-tray.c -ldl -lpthread

#define _POSIX_C_SOURCE 200809L

#include <dlfcn.h>
#include <poll.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "../common/tray_protocol.h"

#define TRAY_DEFAULT_ICON_NAME "network-transmit-receive"
#define TRAY_ACTIVE_ICON_NAME "dialog-warning"

typedef int gboolean;
typedef unsigned int guint;
typedef unsigned long gulong;
typedef void *gpointer;
typedef void (*GCallback)(void);
typedef gboolean (*GSourceFunc)(gpointer data);

// Dynamically resolved GTK3 / GLib / GObject / AppIndicator3 symbols
static gboolean (*fn_gtk_init_check)(int *argc, char ***argv) = NULL;
static void (*fn_gtk_main)(void) = NULL;
static void (*fn_gtk_main_quit)(void) = NULL;
static void *(*fn_gtk_menu_new)(void) = NULL;
static void *(*fn_gtk_menu_item_new_with_label)(const char *label) = NULL;
static void (*fn_gtk_menu_item_set_submenu)(void *menu_item, void *submenu) = NULL;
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
static void (*fn_gtk_status_icon_set_from_icon_name)(void *icon, const char *icon_name) = NULL;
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
static void (*fn_app_indicator_set_icon_full)(void *indicator, const char *icon_name, const char *icon_desc) = NULL;
static void (*fn_app_indicator_set_icon)(void *indicator, const char *icon_name) = NULL;
static void (*fn_app_indicator_set_attention_icon_full)(void *indicator, const char *icon_name, const char *icon_desc) = NULL;
static void (*fn_app_indicator_set_attention_icon)(void *indicator, const char *icon_name) = NULL;

// Optional runtime-loaded X11 symbols for global revoke hotkey on X11 sessions
typedef unsigned long X11Window;
typedef unsigned long X11KeySym;
typedef unsigned char X11KeyCode;
typedef int (*X11ErrorHandler)(void *, void *);

typedef struct {
  int type;
  unsigned long serial;
  int send_event;
  void *display;
  X11Window window;
  X11Window root;
  X11Window subwindow;
  unsigned long time;
  int x;
  int y;
  int x_root;
  int y_root;
  unsigned int state;
  unsigned int keycode;
  int same_screen;
} X11KeyEvent;

typedef union {
  int type;
  X11KeyEvent xkey;
  long pad[24];
} X11Event;

#define X11_KEY_PRESS 2
#define X11_SHIFT_MASK (1u << 0)
#define X11_LOCK_MASK (1u << 1)
#define X11_CONTROL_MASK (1u << 2)
#define X11_MOD1_MASK (1u << 3)
#define X11_MOD2_MASK (1u << 4)
#define X11_GRAB_MODE_ASYNC 1
#define X11_KEY_PRESS_MASK (1L << 0)

static void *(*fn_XOpenDisplay)(const char *display_name) = NULL;
static int (*fn_XCloseDisplay)(void *display) = NULL;
static X11Window (*fn_XDefaultRootWindow)(void *display) = NULL;
static X11KeySym (*fn_XStringToKeysym)(const char *string) = NULL;
static X11KeyCode (*fn_XKeysymToKeycode)(void *display, X11KeySym keysym) = NULL;
static int (*fn_XGrabKey)(void *display, int keycode, unsigned int modifiers,
                          X11Window grab_window, int owner_events,
                          int pointer_mode, int keyboard_mode) = NULL;
static int (*fn_XUngrabKey)(void *display, int keycode, unsigned int modifiers,
                            X11Window grab_window) = NULL;
static int (*fn_XSync)(void *display, int discard) = NULL;
static X11ErrorHandler (*fn_XSetErrorHandler)(X11ErrorHandler handler) = NULL;
static int (*fn_XSelectInput)(void *display, X11Window w, long event_mask) = NULL;
static int (*fn_XPending)(void *display) = NULL;
static int (*fn_XNextEvent)(void *display, X11Event *event_return) = NULL;
static int (*fn_XConnectionNumber)(void *display) = NULL;

static void *g_indicator = NULL;
static void *g_status_icon = NULL;
static void *g_current_menu = NULL;
static int g_rebuilding_menu = 0;

static void *g_x11_display = NULL;
static X11KeyCode g_x11_revoke_keycode = 0;
static int g_x11_supported = 0;
static int g_x11_wake_pipe[2] = {-1, -1};
static volatile int g_x11_desired_active = 0;
static volatile int g_x11_stop = 0;
static volatile int g_x11_grab_error = 0;
static int g_x11_fallback_reported = 0;

static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;
static TrayState g_state;
static char g_action_slots[MAX_MENU_ITEMS][MAX_ID_LEN];
static char g_submenu_action_slots[MAX_SUBMENU_TOTAL_ITEMS][MAX_ID_LEN];

static void signal_x11_hotkey_thread(int desired_active, int stop_thread) {
  if (!g_x11_supported || g_x11_wake_pipe[1] < 0) {
    return;
  }
  g_x11_desired_active = desired_active ? 1 : 0;
  if (stop_thread) {
    g_x11_stop = 1;
  }
  char b = 'w';
  ssize_t ignored = write(g_x11_wake_pipe[1], &b, 1);
  (void)ignored;
}

static int x11_grab_error_handler(void *display, void *err) {
  (void)display;
  (void)err;
  g_x11_grab_error = 1;
  return 0;
}

static void x11_ungrab_revoke_hotkey(void *dpy, X11Window root, X11KeyCode keycode) {
  static const unsigned int lock_combos[4] = {
      0u, X11_LOCK_MASK, X11_MOD2_MASK, X11_LOCK_MASK | X11_MOD2_MASK};
  const unsigned int base_mods = X11_CONTROL_MASK | X11_MOD1_MASK | X11_SHIFT_MASK;
  for (int i = 0; i < 4; i++) {
    fn_XUngrabKey(dpy, (int)keycode, base_mods | lock_combos[i], root);
  }
  fn_XSync(dpy, 0);
}

static int x11_grab_revoke_hotkey(void *dpy, X11Window root, X11KeyCode keycode) {
  static const unsigned int lock_combos[4] = {
      0u, X11_LOCK_MASK, X11_MOD2_MASK, X11_LOCK_MASK | X11_MOD2_MASK};
  const unsigned int base_mods = X11_CONTROL_MASK | X11_MOD1_MASK | X11_SHIFT_MASK;
  g_x11_grab_error = 0;
  X11ErrorHandler prev = fn_XSetErrorHandler(x11_grab_error_handler);
  for (int i = 0; i < 4; i++) {
    fn_XGrabKey(dpy, (int)keycode, base_mods | lock_combos[i], root, 0,
                X11_GRAB_MODE_ASYNC, X11_GRAB_MODE_ASYNC);
  }
  fn_XSync(dpy, 0);
  fn_XSetErrorHandler(prev);
  if (g_x11_grab_error) {
    x11_ungrab_revoke_hotkey(dpy, root, keycode);
    return 0;
  }
  return 1;
}

static void *x11_hotkey_thread(void *arg) {
  (void)arg;
  void *dpy = g_x11_display;
  X11Window root = fn_XDefaultRootWindow(dpy);
  X11KeyCode keycode = g_x11_revoke_keycode;
  int xfd = fn_XConnectionNumber(dpy);
  int grabbed = 0;

  fn_XSelectInput(dpy, root, X11_KEY_PRESS_MASK);
  fn_XSync(dpy, 0);

  while (!g_x11_stop) {
    int want = g_x11_desired_active;
    if (want && !grabbed) {
      if (x11_grab_revoke_hotkey(dpy, root, keycode)) {
        grabbed = 1;
        if (g_x11_fallback_reported) {
          g_x11_fallback_reported = 0;
          emit_capabilities(1, 1);
        }
      } else if (!g_x11_fallback_reported) {
        g_x11_fallback_reported = 1;
        emit_capabilities(0, 1);
      }
    } else if (!want && grabbed) {
      x11_ungrab_revoke_hotkey(dpy, root, keycode);
      grabbed = 0;
    }

    while (fn_XPending(dpy) > 0) {
      X11Event ev;
      fn_XNextEvent(dpy, &ev);
      if (ev.type == X11_KEY_PRESS && ev.xkey.keycode == (unsigned int)keycode) {
        unsigned int mods = ev.xkey.state & (X11_CONTROL_MASK | X11_MOD1_MASK | X11_SHIFT_MASK);
        if (mods == (X11_CONTROL_MASK | X11_MOD1_MASK | X11_SHIFT_MASK)) {
          emit_action("revoke_remote_input");
        }
      }
    }

    struct pollfd fds[2];
    fds[0].fd = xfd;
    fds[0].events = POLLIN;
    fds[0].revents = 0;
    fds[1].fd = g_x11_wake_pipe[0];
    fds[1].events = POLLIN;
    fds[1].revents = 0;

    int rc = poll(fds, 2, -1);
    if (rc < 0) {
      continue;
    }
    if (fds[1].revents & POLLIN) {
      char drain[32];
      ssize_t ignored = read(g_x11_wake_pipe[0], drain, sizeof(drain));
      (void)ignored;
    }
  }

  if (grabbed) {
    x11_ungrab_revoke_hotkey(dpy, root, keycode);
  }
  fn_XCloseDisplay(dpy);
  g_x11_display = NULL;
  return NULL;
}

static int init_x11_global_hotkey(const char *display, const char *wayland) {
  // Never advertise global hotkey on Wayland sessions where XGrabKey cannot
  // intercept key events from native Wayland applications.
  if (wayland && wayland[0]) {
    return 0;
  }
  const char *session_type = getenv("XDG_SESSION_TYPE");
  if (session_type && strcmp(session_type, "wayland") == 0) {
    return 0;
  }
  if (!display || !display[0]) {
    return 0;
  }

  void *x11 = dlopen("libX11.so.6", RTLD_LAZY);
  if (!x11) {
    return 0;
  }

  *(void **)(&fn_XOpenDisplay) = dlsym(x11, "XOpenDisplay");
  *(void **)(&fn_XCloseDisplay) = dlsym(x11, "XCloseDisplay");
  *(void **)(&fn_XDefaultRootWindow) = dlsym(x11, "XDefaultRootWindow");
  *(void **)(&fn_XStringToKeysym) = dlsym(x11, "XStringToKeysym");
  *(void **)(&fn_XKeysymToKeycode) = dlsym(x11, "XKeysymToKeycode");
  *(void **)(&fn_XGrabKey) = dlsym(x11, "XGrabKey");
  *(void **)(&fn_XUngrabKey) = dlsym(x11, "XUngrabKey");
  *(void **)(&fn_XSync) = dlsym(x11, "XSync");
  *(void **)(&fn_XSetErrorHandler) = dlsym(x11, "XSetErrorHandler");
  *(void **)(&fn_XSelectInput) = dlsym(x11, "XSelectInput");
  *(void **)(&fn_XPending) = dlsym(x11, "XPending");
  *(void **)(&fn_XNextEvent) = dlsym(x11, "XNextEvent");
  *(void **)(&fn_XConnectionNumber) = dlsym(x11, "XConnectionNumber");

  if (!fn_XOpenDisplay || !fn_XCloseDisplay || !fn_XDefaultRootWindow ||
      !fn_XStringToKeysym || !fn_XKeysymToKeycode || !fn_XGrabKey ||
      !fn_XUngrabKey || !fn_XSync || !fn_XSetErrorHandler ||
      !fn_XSelectInput || !fn_XPending || !fn_XNextEvent || !fn_XConnectionNumber) {
    return 0;
  }

  void *dpy = fn_XOpenDisplay(display);
  if (!dpy) {
    return 0;
  }
  X11KeySym sym = fn_XStringToKeysym("R");
  X11KeyCode keycode = sym ? fn_XKeysymToKeycode(dpy, sym) : 0;
  if (!keycode) {
    fn_XCloseDisplay(dpy);
    return 0;
  }
  if (pipe(g_x11_wake_pipe) != 0) {
    fn_XCloseDisplay(dpy);
    return 0;
  }

  g_x11_display = dpy;
  g_x11_revoke_keycode = keycode;
  g_x11_supported = 1;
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
  static TrayState snapshot;
  pthread_mutex_lock(&g_lock);
  snapshot = g_state;
  pthread_mutex_unlock(&g_lock);

  g_rebuilding_menu = 1;
  void *next_menu = fn_gtk_menu_new();
  int item_count = snapshot.item_count;
  if (item_count < 0) item_count = 0;
  if (item_count > MAX_MENU_ITEMS) item_count = MAX_MENU_ITEMS;
  int total_sub_items = snapshot.submenu_item_count;
  if (total_sub_items < 0) total_sub_items = 0;
  if (total_sub_items > MAX_SUBMENU_TOTAL_ITEMS) total_sub_items = MAX_SUBMENU_TOTAL_ITEMS;

  for (int i = 0; i < item_count; i++) {
    TrayItem *item = &snapshot.items[i];
    void *widget = NULL;
    if (item->is_separator) {
      widget = fn_gtk_separator_menu_item_new();
    } else if (item->is_submenu) {
      widget = fn_gtk_menu_item_new_with_label(item->label);
      if (widget) {
        fn_gtk_widget_set_sensitive(widget, item->enabled ? 1 : 0);
        void *sub_menu = fn_gtk_menu_new();
        if (sub_menu) {
          for (int c = 0; c < item->child_count && c < MAX_SUBMENU_ITEMS; c++) {
            int pool_idx = item->child_offset + c;
            if (pool_idx < 0 || pool_idx >= total_sub_items) {
              break;
            }
            TraySubmenuItem *child = &snapshot.submenu_items[pool_idx];
            void *child_widget = NULL;
            if (child->is_separator) {
              child_widget = fn_gtk_separator_menu_item_new();
            } else if (child->is_checkbox) {
              child_widget = fn_gtk_check_menu_item_new_with_label(child->label);
              if (child_widget) {
                fn_gtk_check_menu_item_set_active(child_widget, child->checked ? 1 : 0);
              }
            } else {
              child_widget = fn_gtk_menu_item_new_with_label(child->label);
            }
            if (!child_widget) continue;
            if (!child->is_separator) {
              fn_gtk_widget_set_sensitive(child_widget, child->enabled ? 1 : 0);
              if (child->enabled && child->id[0]) {
                snprintf(g_submenu_action_slots[pool_idx], MAX_ID_LEN, "%s", child->id);
                const char *sig = child->is_checkbox ? "toggled" : "activate";
                fn_g_signal_connect_data(
                    child_widget, sig, (GCallback)on_menu_item_activate,
                    (gpointer)g_submenu_action_slots[pool_idx], NULL, 0);
              }
            }
            fn_gtk_menu_shell_append(sub_menu, child_widget);
          }
          fn_gtk_widget_show_all(sub_menu);
          fn_gtk_menu_item_set_submenu(widget, sub_menu);
        }
        fn_gtk_menu_shell_append(next_menu, widget);
      }
      continue;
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
        snprintf(g_action_slots[i], MAX_ID_LEN, "%s", item->id);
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
  const int remote_input_active = snapshot.remote_input_active ? 1 : 0;
  const char *icon_name = remote_input_active ? TRAY_ACTIVE_ICON_NAME : TRAY_DEFAULT_ICON_NAME;

  if (g_indicator) {
    fn_app_indicator_set_menu(g_indicator, g_current_menu);
    if (fn_app_indicator_set_title) {
      fn_app_indicator_set_title(g_indicator, tooltip);
    }
    if (fn_app_indicator_set_icon_full) {
      fn_app_indicator_set_icon_full(
          g_indicator, icon_name, remote_input_active ? "Remote Control Active" : "AirBridge");
    } else if (fn_app_indicator_set_icon) {
      fn_app_indicator_set_icon(g_indicator, icon_name);
    }
    if (fn_app_indicator_set_status) {
      // 2 = APP_INDICATOR_STATUS_ATTENTION, 1 = APP_INDICATOR_STATUS_ACTIVE
      fn_app_indicator_set_status(g_indicator, remote_input_active ? 2 : 1);
    }
  } else if (g_status_icon) {
    if (fn_gtk_status_icon_set_from_icon_name) {
      fn_gtk_status_icon_set_from_icon_name(g_status_icon, icon_name);
    }
    if (fn_gtk_status_icon_set_tooltip_text) {
      fn_gtk_status_icon_set_tooltip_text(g_status_icon, tooltip);
    }
  }

  signal_x11_hotkey_thread(remote_input_active, 0);

  if (old_menu && fn_gtk_widget_destroy) {
    fn_gtk_widget_destroy(old_menu);
  }
  return 0; // G_SOURCE_REMOVE
}

static gboolean quit_idle(gpointer data) {
  (void)data;
  signal_x11_hotkey_thread(0, 1);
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
  const size_t line_size = 65536;
  char *line = (char *)malloc(line_size);
  TrayState *next = (TrayState *)malloc(sizeof(TrayState));
  if (!line || !next) {
    free(line);
    free(next);
    fn_g_idle_add(quit_idle, NULL);
    return NULL;
  }
  while (fgets(line, (int)line_size, stdin) != NULL) {
    char cmd_type[32];
    if (!parse_command(line, next, cmd_type, sizeof(cmd_type))) {
      continue;
    }
    if (strcmp(cmd_type, "quit") == 0) {
      free(line);
      free(next);
      fn_g_idle_add(quit_idle, NULL);
      return NULL;
    }
    if (strcmp(cmd_type, "update") == 0) {
      pthread_mutex_lock(&g_lock);
      g_state = *next;
      pthread_mutex_unlock(&g_lock);
      fn_g_idle_add(apply_update_idle, NULL);
    }
  }
  free(line);
  free(next);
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
  *(void **)(&fn_gtk_menu_item_set_submenu) = dlsym(gtk, "gtk_menu_item_set_submenu");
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
  *(void **)(&fn_gtk_status_icon_set_from_icon_name) = dlsym(gtk, "gtk_status_icon_set_from_icon_name");
  *(void **)(&fn_gtk_status_icon_set_tooltip_text) = dlsym(gtk, "gtk_status_icon_set_tooltip_text");
  *(void **)(&fn_gtk_status_icon_set_visible) = dlsym(gtk, "gtk_status_icon_set_visible");

  *(void **)(&fn_g_signal_connect_data) = dlsym(gobj, "g_signal_connect_data");
  *(void **)(&fn_g_idle_add) = dlsym(glib, "g_idle_add");

  return fn_gtk_init_check && fn_gtk_main && fn_gtk_main_quit &&
         fn_gtk_menu_new && fn_gtk_menu_item_new_with_label &&
         fn_gtk_menu_item_set_submenu &&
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
  *(void **)(&fn_app_indicator_set_icon_full) = dlsym(ai, "app_indicator_set_icon_full");
  *(void **)(&fn_app_indicator_set_icon) = dlsym(ai, "app_indicator_set_icon");
  *(void **)(&fn_app_indicator_set_attention_icon_full) = dlsym(ai, "app_indicator_set_attention_icon_full");
  *(void **)(&fn_app_indicator_set_attention_icon) = dlsym(ai, "app_indicator_set_attention_icon");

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
    g_indicator = fn_app_indicator_new("airbridge-tray", TRAY_DEFAULT_ICON_NAME, 0);
    if (g_indicator) {
      fn_app_indicator_set_status(g_indicator, 1);
      if (fn_app_indicator_set_attention_icon_full) {
        fn_app_indicator_set_attention_icon_full(
            g_indicator, TRAY_ACTIVE_ICON_NAME, "Remote Control Active");
      } else if (fn_app_indicator_set_attention_icon) {
        fn_app_indicator_set_attention_icon(g_indicator, TRAY_ACTIVE_ICON_NAME);
      }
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
    g_status_icon = fn_gtk_status_icon_new_from_icon_name(TRAY_DEFAULT_ICON_NAME);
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

  pthread_t x11_thread;
  int x11_started = 0;
  if (init_x11_global_hotkey(display, wayland)) {
    if (pthread_create(&x11_thread, NULL, x11_hotkey_thread, NULL) == 0) {
      x11_started = 1;
    } else {
      g_x11_supported = 0;
      if (g_x11_display && fn_XCloseDisplay) {
        fn_XCloseDisplay(g_x11_display);
        g_x11_display = NULL;
      }
      if (g_x11_wake_pipe[0] >= 0) close(g_x11_wake_pipe[0]);
      if (g_x11_wake_pipe[1] >= 0) close(g_x11_wake_pipe[1]);
      g_x11_wake_pipe[0] = -1;
      g_x11_wake_pipe[1] = -1;
    }
  }

  emit_ready_with_caps(backend, x11_started, 1);

  pthread_t reader;
  if (pthread_create(&reader, NULL, stdin_reader_thread, NULL) != 0) {
    signal_x11_hotkey_thread(0, 1);
    emit_json_raw("{\"type\":\"unavailable\",\"reason\":\"Failed to start stdin reader\"}");
    return 0;
  }

  fn_gtk_main();
  signal_x11_hotkey_thread(0, 1);
  if (x11_started) {
    pthread_join(x11_thread, NULL);
    if (g_x11_wake_pipe[0] >= 0) close(g_x11_wake_pipe[0]);
    if (g_x11_wake_pipe[1] >= 0) close(g_x11_wake_pipe[1]);
  }
  pthread_detach(reader);
  return 0;
}
