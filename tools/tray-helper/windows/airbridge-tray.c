// Native Windows system tray helper for AirBridge (Shell_NotifyIconW + Win32 menu).
// Communicates with server/lib/trayController.js using NDJSON over stdin/stdout.
// Build (MinGW): gcc -O2 -Wall -Wextra -mwindows -o airbridge-tray.exe airbridge-tray.c -lshell32 -luser32 -lgdi32
// Build (MSVC):  cl /nologo /O2 /Fe:airbridge-tray.exe airbridge-tray.c shell32.lib user32.lib gdi32.lib

#define UNICODE
#define _UNICODE
#define WIN32_LEAN_AND_MEAN

#include <windows.h>
#include <shellapi.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define WM_TRAY_ICON (WM_APP + 1)
#define WM_TRAY_UPDATE (WM_APP + 2)
#define WM_TRAY_QUIT (WM_APP + 3)
#define TRAY_ICON_UID 1001
#define CMD_BASE_ID 2000
#define MAX_MENU_ITEMS 64
#define MAX_TEXT_LEN 256
#define MAX_ID_LEN 64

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

static HWND g_hwnd = NULL;
static NOTIFYICONDATAW g_nid;
static HICON g_icon = NULL;
static CRITICAL_SECTION g_lock;
static TrayState g_state;
static int g_icon_added = 0;

static void emit_json_raw(const char *line) {
  fputs(line, stdout);
  fputc('\n', stdout);
  fflush(stdout);
}

static void emit_action(const char *action_id) {
  if (!action_id || !action_id[0]) {
    return;
  }
  printf("{\"type\":\"action\",\"id\":\"");
  for (const char *p = action_id; *p; p++) {
    if (*p == '"' || *p == '\\') {
      putchar('\\');
    }
    putchar(*p);
  }
  printf("\"}\n");
  fflush(stdout);
}

static void utf8_to_wide(const char *src, wchar_t *dst, int dst_chars) {
  if (!dst || dst_chars <= 0) return;
  dst[0] = L'\0';
  if (!src || !src[0]) return;
  MultiByteToWideChar(CP_UTF8, 0, src, -1, dst, dst_chars);
  dst[dst_chars - 1] = L'\0';
}

// Minimal JSON string extractor for well-formed single-line commands from trayController.js.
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
  if (out && out_size > 0) {
    out[idx] = '\0';
  }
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

static int parse_update_command(const char *line, TrayState *next, char *cmd_type, size_t cmd_type_size) {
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

static HICON create_airbridge_icon(void) {
  const int size = 16;
  BITMAPV5HEADER bi;
  memset(&bi, 0, sizeof(bi));
  bi.bV5Size = sizeof(BITMAPV5HEADER);
  bi.bV5Width = size;
  bi.bV5Height = -size;
  bi.bV5Planes = 1;
  bi.bV5BitCount = 32;
  bi.bV5Compression = BI_BITFIELDS;
  bi.bV5RedMask = 0x00FF0000;
  bi.bV5GreenMask = 0x0000FF00;
  bi.bV5BlueMask = 0x000000FF;
  bi.bV5AlphaMask = 0xFF000000;

  void *bits = NULL;
  HDC hdc = GetDC(NULL);
  HBITMAP color_bmp = CreateDIBSection(hdc, (BITMAPINFO *)&bi, DIB_RGB_COLORS, &bits, NULL, 0);
  ReleaseDC(NULL, hdc);
  if (!color_bmp || !bits) {
    return LoadIconW(NULL, IDI_APPLICATION);
  }

  unsigned int *pixels = (unsigned int *)bits;
  for (int y = 0; y < size; y++) {
    for (int x = 0; x < size; x++) {
      int dx = x - 7;
      int dy = y - 11;
      int d2 = dx * dx + dy * dy;
      unsigned int color = 0x00000000;
      if (d2 <= 4) {
        color = 0xFF2563EB; // center blue dot
      } else if (y <= 11 && d2 >= 20 && d2 <= 34) {
        color = 0xFF2563EB; // inner arc
      } else if (y <= 10 && d2 >= 52 && d2 <= 74) {
        color = 0xFF1D4ED8; // outer arc
      }
      pixels[y * size + x] = color;
    }
  }

  HBITMAP mask_bmp = CreateBitmap(size, size, 1, 1, NULL);
  ICONINFO ii;
  memset(&ii, 0, sizeof(ii));
  ii.fIcon = TRUE;
  ii.hbmMask = mask_bmp;
  ii.hbmColor = color_bmp;
  HICON icon = CreateIconIndirect(&ii);
  DeleteObject(color_bmp);
  DeleteObject(mask_bmp);
  return icon ? icon : LoadIconW(NULL, IDI_APPLICATION);
}

static void show_context_menu(HWND hwnd) {
  HMENU menu = CreatePopupMenu();
  if (!menu) return;

  EnterCriticalSection(&g_lock);
  for (int i = 0; i < g_state.item_count; i++) {
    TrayItem *item = &g_state.items[i];
    if (item->is_separator) {
      AppendMenuW(menu, MF_SEPARATOR, 0, NULL);
      continue;
    }
    wchar_t wlabel[MAX_TEXT_LEN];
    utf8_to_wide(item->label, wlabel, MAX_TEXT_LEN);
    UINT flags = MF_STRING;
    if (!item->enabled) flags |= MF_GRAYED;
    if (item->is_checkbox && item->checked) flags |= MF_CHECKED;
    AppendMenuW(menu, flags, (UINT_PTR)(CMD_BASE_ID + i), wlabel);
  }
  LeaveCriticalSection(&g_lock);

  POINT pt;
  GetCursorPos(&pt);
  SetForegroundWindow(hwnd);
  UINT cmd = TrackPopupMenuEx(
      menu,
      TPM_RETURNCMD | TPM_RIGHTBUTTON | TPM_NONOTIFY,
      pt.x,
      pt.y,
      hwnd,
      NULL);
  DestroyMenu(menu);
  PostMessageW(hwnd, WM_NULL, 0, 0);

  if (cmd >= CMD_BASE_ID) {
    int idx = (int)(cmd - CMD_BASE_ID);
    char action_id[MAX_ID_LEN] = {0};
    EnterCriticalSection(&g_lock);
    if (idx >= 0 && idx < g_state.item_count && g_state.items[idx].enabled) {
      strncpy(action_id, g_state.items[idx].id, sizeof(action_id) - 1);
    }
    LeaveCriticalSection(&g_lock);
    if (action_id[0]) {
      emit_action(action_id);
    }
  }
}

static LRESULT CALLBACK tray_wnd_proc(HWND hwnd, UINT msg, WPARAM wparam, LPARAM lparam) {
  switch (msg) {
    case WM_TRAY_ICON:
      if (lparam == WM_RBUTTONUP || lparam == WM_CONTEXTMENU) {
        show_context_menu(hwnd);
      } else if (lparam == WM_LBUTTONUP || lparam == WM_LBUTTONDBLCLK) {
        emit_action("open_dashboard");
      }
      return 0;

    case WM_TRAY_UPDATE: {
      EnterCriticalSection(&g_lock);
      utf8_to_wide(g_state.tooltip[0] ? g_state.tooltip : "AirBridge", g_nid.szTip, 128);
      LeaveCriticalSection(&g_lock);
      if (g_icon_added) {
        g_nid.uFlags = NIF_TIP;
        Shell_NotifyIconW(NIM_MODIFY, &g_nid);
      }
      return 0;
    }

    case WM_TRAY_QUIT:
      DestroyWindow(hwnd);
      return 0;

    case WM_DESTROY:
      if (g_icon_added) {
        Shell_NotifyIconW(NIM_DELETE, &g_nid);
        g_icon_added = 0;
      }
      PostQuitMessage(0);
      return 0;

    default:
      return DefWindowProcW(hwnd, msg, wparam, lparam);
  }
}

static DWORD WINAPI stdin_reader_thread(LPVOID param) {
  (void)param;
  char line[16384];
  while (fgets(line, sizeof(line), stdin) != NULL) {
    TrayState next;
    char cmd_type[32];
    if (!parse_update_command(line, &next, cmd_type, sizeof(cmd_type))) {
      continue;
    }
    if (strcmp(cmd_type, "quit") == 0) {
      if (g_hwnd) PostMessageW(g_hwnd, WM_TRAY_QUIT, 0, 0);
      return 0;
    }
    if (strcmp(cmd_type, "update") == 0) {
      EnterCriticalSection(&g_lock);
      g_state = next;
      LeaveCriticalSection(&g_lock);
      if (g_hwnd) PostMessageW(g_hwnd, WM_TRAY_UPDATE, 0, 0);
    }
  }
  if (g_hwnd) PostMessageW(g_hwnd, WM_TRAY_QUIT, 0, 0);
  return 0;
}

int main(void) {
  InitializeCriticalSection(&g_lock);
  memset(&g_state, 0, sizeof(g_state));
  strncpy(g_state.tooltip, "AirBridge", sizeof(g_state.tooltip) - 1);

  HINSTANCE hinst = GetModuleHandleW(NULL);
  WNDCLASSW wc;
  memset(&wc, 0, sizeof(wc));
  wc.lpfnWndProc = tray_wnd_proc;
  wc.hInstance = hinst;
  wc.lpszClassName = L"AirBridgeTrayHelperWindow";

  if (!RegisterClassW(&wc)) {
    emit_json_raw("{\"type\":\"unavailable\",\"reason\":\"RegisterClassW failed\"}");
    return 0;
  }

  g_hwnd = CreateWindowExW(
      0, wc.lpszClassName, L"AirBridge Tray", 0,
      0, 0, 0, 0, HWND_MESSAGE, NULL, hinst, NULL);
  if (!g_hwnd) {
    emit_json_raw("{\"type\":\"unavailable\",\"reason\":\"CreateWindowExW failed\"}");
    return 0;
  }

  g_icon = create_airbridge_icon();
  memset(&g_nid, 0, sizeof(g_nid));
  g_nid.cbSize = sizeof(NOTIFYICONDATAW);
  g_nid.hWnd = g_hwnd;
  g_nid.uID = TRAY_ICON_UID;
  g_nid.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP;
  g_nid.uCallbackMessage = WM_TRAY_ICON;
  g_nid.hIcon = g_icon;
  utf8_to_wide("AirBridge", g_nid.szTip, 128);

  if (!Shell_NotifyIconW(NIM_ADD, &g_nid)) {
    emit_json_raw("{\"type\":\"unavailable\",\"reason\":\"Shell_NotifyIconW failed\"}");
    DestroyWindow(g_hwnd);
    return 0;
  }
  g_icon_added = 1;

  emit_json_raw("{\"type\":\"ready\",\"backend\":\"shell_notify_icon\"}");

  HANDLE thread = CreateThread(NULL, 0, stdin_reader_thread, NULL, 0, NULL);
  MSG msg;
  while (GetMessageW(&msg, NULL, 0, 0) > 0) {
    TranslateMessage(&msg);
    DispatchMessageW(&msg);
  }

  if (thread) {
    WaitForSingleObject(thread, 500);
    CloseHandle(thread);
  }
  if (g_icon) {
    DestroyIcon(g_icon);
  }
  DeleteCriticalSection(&g_lock);
  return 0;
}
