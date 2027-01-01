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

#include "../common/tray_protocol.h"

#define WM_TRAY_ICON (WM_APP + 1)
#define WM_TRAY_UPDATE (WM_APP + 2)
#define WM_TRAY_QUIT (WM_APP + 3)
#define TRAY_ICON_UID 1001
#define CMD_BASE_ID 2000
#define CMD_SUBMENU_BASE_ID 3000
#define HOTKEY_REVOKE_REMOTE_INPUT_ID 1
#ifndef MOD_NOREPEAT
#define MOD_NOREPEAT 0x4000
#endif
#define HOTKEY_REVOKE_MODS (MOD_CONTROL | MOD_ALT | MOD_SHIFT | MOD_NOREPEAT)
#define HOTKEY_REVOKE_VK 'R'

static HWND g_hwnd = NULL;
static NOTIFYICONDATAW g_nid;
static HICON g_icon = NULL;
static HICON g_active_icon = NULL;
static CRITICAL_SECTION g_lock;
static TrayState g_state;
static int g_icon_added = 0;
static int g_hotkey_registered = 0;
static int g_hotkey_fallback_reported = 0;

static void utf8_to_wide(const char *src, wchar_t *dst, int dst_chars) {
  if (!dst || dst_chars <= 0) return;
  dst[0] = L'\0';
  if (!src || !src[0]) return;
  MultiByteToWideChar(CP_UTF8, 0, src, -1, dst, dst_chars);
  dst[dst_chars - 1] = L'\0';
}

static HICON create_airbridge_icon(int active_badge) {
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
      if (active_badge) {
        int bdx = x - 12;
        int bdy = y - 3;
        int bd2 = bdx * bdx + bdy * bdy;
        if (bd2 <= 5) {
          color = 0xFFEF4444; // active remote-control red badge
        } else if (bd2 <= 9) {
          color = 0xFFFFFFFF; // crisp contrast ring around badge
        }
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

static void sync_global_revoke_hotkey(HWND hwnd, int remote_input_active) {
  if (remote_input_active) {
    if (!g_hotkey_registered) {
      if (RegisterHotKey(hwnd, HOTKEY_REVOKE_REMOTE_INPUT_ID, HOTKEY_REVOKE_MODS, HOTKEY_REVOKE_VK)) {
        g_hotkey_registered = 1;
        if (g_hotkey_fallback_reported) {
          g_hotkey_fallback_reported = 0;
          emit_capabilities(1, 1);
        }
      } else if (!g_hotkey_fallback_reported) {
        g_hotkey_fallback_reported = 1;
        emit_capabilities(0, 1);
      }
    }
  } else if (g_hotkey_registered) {
    UnregisterHotKey(hwnd, HOTKEY_REVOKE_REMOTE_INPUT_ID);
    g_hotkey_registered = 0;
  }
}

static const char *resolve_snapshot_action(const TrayState *snapshot, UINT cmd) {
  if (!snapshot || cmd < CMD_BASE_ID) {
    return NULL;
  }

  if (cmd >= CMD_SUBMENU_BASE_ID) {
    int sub_count = snapshot->submenu_item_count;
    if (sub_count < 0) sub_count = 0;
    if (sub_count > MAX_SUBMENU_TOTAL_ITEMS) sub_count = MAX_SUBMENU_TOTAL_ITEMS;

    int pool_idx = (int)(cmd - CMD_SUBMENU_BASE_ID);
    if (pool_idx < 0 || pool_idx >= sub_count) {
      return NULL;
    }
    const TraySubmenuItem *sub_item = &snapshot->submenu_items[pool_idx];
    if (sub_item->is_separator || !sub_item->enabled || !sub_item->id[0]) {
      return NULL;
    }
    return sub_item->id;
  }

  int item_count = snapshot->item_count;
  if (item_count < 0) item_count = 0;
  if (item_count > MAX_MENU_ITEMS) item_count = MAX_MENU_ITEMS;

  int idx = (int)(cmd - CMD_BASE_ID);
  if (idx < 0 || idx >= item_count) {
    return NULL;
  }
  const TrayItem *item = &snapshot->items[idx];
  if (item->is_separator || item->is_submenu || !item->enabled || !item->id[0]) {
    return NULL;
  }
  return item->id;
}

static void show_context_menu(HWND hwnd) {
  HMENU menu = CreatePopupMenu();
  if (!menu) return;

  TrayState *snapshot = (TrayState *)malloc(sizeof(TrayState));
  if (!snapshot) {
    DestroyMenu(menu);
    return;
  }

  EnterCriticalSection(&g_lock);
  *snapshot = g_state;
  LeaveCriticalSection(&g_lock);

  int item_count = snapshot->item_count;
  if (item_count < 0) item_count = 0;
  if (item_count > MAX_MENU_ITEMS) item_count = MAX_MENU_ITEMS;

  int total_sub_items = snapshot->submenu_item_count;
  if (total_sub_items < 0) total_sub_items = 0;
  if (total_sub_items > MAX_SUBMENU_TOTAL_ITEMS) total_sub_items = MAX_SUBMENU_TOTAL_ITEMS;

  for (int i = 0; i < item_count; i++) {
    const TrayItem *item = &snapshot->items[i];
    if (item->is_separator) {
      AppendMenuW(menu, MF_SEPARATOR, 0, NULL);
      continue;
    }
    wchar_t wlabel[MAX_TEXT_LEN];
    utf8_to_wide(item->label, wlabel, MAX_TEXT_LEN);

    if (item->is_submenu) {
      HMENU sub = CreatePopupMenu();
      if (!sub) continue;
      for (int c = 0; c < item->child_count && c < MAX_SUBMENU_ITEMS; c++) {
        int pool_idx = item->child_offset + c;
        if (pool_idx < 0 || pool_idx >= total_sub_items) {
          break;
        }
        const TraySubmenuItem *child = &snapshot->submenu_items[pool_idx];
        if (child->is_separator) {
          AppendMenuW(sub, MF_SEPARATOR, 0, NULL);
          continue;
        }
        wchar_t child_wlabel[MAX_TEXT_LEN];
        utf8_to_wide(child->label, child_wlabel, MAX_TEXT_LEN);
        UINT child_flags = MF_STRING;
        if (!child->enabled) child_flags |= MF_GRAYED;
        if (child->is_checkbox && child->checked) child_flags |= MF_CHECKED;
        AppendMenuW(sub, child_flags, (UINT_PTR)(CMD_SUBMENU_BASE_ID + pool_idx), child_wlabel);
      }
      UINT sub_flags = MF_POPUP | MF_STRING;
      if (!item->enabled) sub_flags |= MF_GRAYED;
      if (!AppendMenuW(menu, sub_flags, (UINT_PTR)sub, wlabel)) {
        DestroyMenu(sub);
      }
      continue;
    }

    UINT flags = MF_STRING;
    if (!item->enabled) flags |= MF_GRAYED;
    if (item->is_checkbox && item->checked) flags |= MF_CHECKED;
    AppendMenuW(menu, flags, (UINT_PTR)(CMD_BASE_ID + i), wlabel);
  }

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

  const char *action_id = resolve_snapshot_action(snapshot, cmd);
  if (action_id) {
    emit_action(action_id);
  }
  free(snapshot);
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

    case WM_HOTKEY:
      if (wparam == HOTKEY_REVOKE_REMOTE_INPUT_ID) {
        emit_action("revoke_remote_input");
      }
      return 0;

    case WM_TRAY_UPDATE: {
      int remote_input_active = 0;
      EnterCriticalSection(&g_lock);
      utf8_to_wide(g_state.tooltip[0] ? g_state.tooltip : "AirBridge", g_nid.szTip, 128);
      remote_input_active = g_state.remote_input_active ? 1 : 0;
      LeaveCriticalSection(&g_lock);
      sync_global_revoke_hotkey(hwnd, remote_input_active);
      if (g_icon_added) {
        g_nid.hIcon = (remote_input_active && g_active_icon) ? g_active_icon : g_icon;
        g_nid.uFlags = NIF_TIP | NIF_ICON;
        Shell_NotifyIconW(NIM_MODIFY, &g_nid);
      }
      return 0;
    }

    case WM_TRAY_QUIT:
      DestroyWindow(hwnd);
      return 0;

    case WM_DESTROY:
      sync_global_revoke_hotkey(hwnd, 0);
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
  const size_t line_size = 65536;
  char *line = (char *)malloc(line_size);
  TrayState *next = (TrayState *)malloc(sizeof(TrayState));
  if (!line || !next) {
    free(line);
    free(next);
    if (g_hwnd) PostMessageW(g_hwnd, WM_TRAY_QUIT, 0, 0);
    return 0;
  }
  while (fgets(line, (int)line_size, stdin) != NULL) {
    char cmd_type[32];
    if (!parse_command(line, next, cmd_type, sizeof(cmd_type))) {
      continue;
    }
    if (strcmp(cmd_type, "quit") == 0) {
      free(line);
      free(next);
      if (g_hwnd) PostMessageW(g_hwnd, WM_TRAY_QUIT, 0, 0);
      return 0;
    }
    if (strcmp(cmd_type, "update") == 0) {
      EnterCriticalSection(&g_lock);
      g_state = *next;
      LeaveCriticalSection(&g_lock);
      if (g_hwnd) PostMessageW(g_hwnd, WM_TRAY_UPDATE, 0, 0);
    }
  }
  free(line);
  free(next);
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

  g_icon = create_airbridge_icon(0);
  g_active_icon = create_airbridge_icon(1);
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
    if (g_icon) DestroyIcon(g_icon);
    if (g_active_icon) DestroyIcon(g_active_icon);
    return 0;
  }
  g_icon_added = 1;

  emit_ready_with_caps("shell_notify_icon", 1, 1);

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
  if (g_active_icon) {
    DestroyIcon(g_active_icon);
  }
  DeleteCriticalSection(&g_lock);
  return 0;
}
