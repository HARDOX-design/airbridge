#ifndef AIRBRIDGE_TRAY_PROTOCOL_H
#define AIRBRIDGE_TRAY_PROTOCOL_H

#include <stddef.h>
#include <stdio.h>
#include <string.h>

#define TRAY_PROTOCOL_VERSION 4
#define MAX_MENU_ITEMS 64
#define MAX_SUBMENU_ITEMS 16
#define MAX_SUBMENU_TOTAL_ITEMS 128
#define MAX_TEXT_LEN 256
#define MAX_ID_LEN 64

#if defined(__GNUC__) || defined(__clang__)
#define TRAY_MAYBE_UNUSED __attribute__((unused))
#else
#define TRAY_MAYBE_UNUSED
#endif

typedef struct {
  int is_separator;
  int is_checkbox;
  int enabled;
  int checked;
  char id[MAX_ID_LEN];
  char label[MAX_TEXT_LEN];
} TraySubmenuItem;

typedef struct {
  int is_separator;
  int is_checkbox;
  int is_submenu;
  int enabled;
  int checked;
  char id[MAX_ID_LEN];
  char label[MAX_TEXT_LEN];
  int child_offset;
  int child_count;
} TrayItem;

typedef struct {
  char tooltip[MAX_TEXT_LEN];
  int remote_input_active;
  int item_count;
  TrayItem items[MAX_MENU_ITEMS];
  int submenu_item_count;
  TraySubmenuItem submenu_items[MAX_SUBMENU_TOTAL_ITEMS];
} TrayState;

static void emit_json_raw(const char *line) {
  fputs(line, stdout);
  fputc('\n', stdout);
  fflush(stdout);
}

static TRAY_MAYBE_UNUSED void emit_ready_with_caps(
    const char *backend, int global_revoke_hotkey, int status_badge) {
  if (!backend || !backend[0]) return;
  printf("{\"type\":\"ready\",\"backend\":\"");
  for (const char *p = backend; *p; p++) {
    if (*p == '"' || *p == '\\') putchar('\\');
    putchar(*p);
  }
  printf(
      "\",\"protocolVersion\":%d,\"capabilities\":{\"submenu\":true,"
      "\"globalRevokeHotkey\":%s,\"statusBadge\":%s,\"dragDrop\":false}}\n",
      TRAY_PROTOCOL_VERSION,
      global_revoke_hotkey ? "true" : "false",
      status_badge ? "true" : "false");
  fflush(stdout);
}

static TRAY_MAYBE_UNUSED void emit_ready(const char *backend) {
  emit_ready_with_caps(backend, 0, 0);
}

static TRAY_MAYBE_UNUSED void emit_capabilities(int global_revoke_hotkey, int status_badge) {
  printf(
      "{\"type\":\"capabilities\",\"protocolVersion\":%d,\"capabilities\":{\"submenu\":true,"
      "\"globalRevokeHotkey\":%s,\"statusBadge\":%s,\"dragDrop\":false}}\n",
      TRAY_PROTOCOL_VERSION,
      global_revoke_hotkey ? "true" : "false",
      status_badge ? "true" : "false");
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

// Minimal JSON string extractor for well-formed single-line commands from trayController.js.
static const char *skip_ws(const char *p) {
  while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') p++;
  return p;
}

static int parse_hex4(const char *p, unsigned int *out) {
  unsigned int val = 0;
  for (int i = 0; i < 4; i++) {
    unsigned char c = (unsigned char)p[i];
    unsigned int digit;
    if (c >= '0' && c <= '9') {
      digit = (unsigned int)(c - '0');
    } else if (c >= 'a' && c <= 'f') {
      digit = (unsigned int)(c - 'a' + 10);
    } else if (c >= 'A' && c <= 'F') {
      digit = (unsigned int)(c - 'A' + 10);
    } else {
      return 0;
    }
    val = (val << 4) | digit;
  }
  *out = val;
  return 1;
}

static size_t encode_utf8(unsigned int cp, char out[4]) {
  if (cp <= 0x7Fu) {
    out[0] = (char)cp;
    return 1;
  }
  if (cp <= 0x7FFu) {
    out[0] = (char)(0xC0u | (cp >> 6));
    out[1] = (char)(0x80u | (cp & 0x3Fu));
    return 2;
  }
  if (cp <= 0xFFFFu) {
    out[0] = (char)(0xE0u | (cp >> 12));
    out[1] = (char)(0x80u | ((cp >> 6) & 0x3Fu));
    out[2] = (char)(0x80u | (cp & 0x3Fu));
    return 3;
  }
  if (cp <= 0x10FFFFu) {
    out[0] = (char)(0xF0u | (cp >> 18));
    out[1] = (char)(0x80u | ((cp >> 12) & 0x3Fu));
    out[2] = (char)(0x80u | ((cp >> 6) & 0x3Fu));
    out[3] = (char)(0x80u | (cp & 0x3Fu));
    return 4;
  }
  out[0] = (char)0xEFu;
  out[1] = (char)0xBFu;
  out[2] = (char)0xBDu;
  return 3;
}

static const char *parse_json_string(const char *p, char *out, size_t out_size) {
  if (*p != '"') return NULL;
  p++;
  size_t idx = 0;
  int truncated = 0;
  while (*p && *p != '"') {
    char buf[4];
    size_t len = 1;
    char ch = *p++;
    if (ch == '\\') {
      if (!*p) break;
      char esc = *p++;
      switch (esc) {
        case '"': buf[0] = '"'; break;
        case '\\': buf[0] = '\\'; break;
        case '/': buf[0] = '/'; break;
        case 'b': buf[0] = '\b'; break;
        case 'f': buf[0] = '\f'; break;
        case 'n': buf[0] = '\n'; break;
        case 'r': buf[0] = '\r'; break;
        case 't': buf[0] = '\t'; break;
        case 'u': {
          unsigned int cp = 0;
          if (parse_hex4(p, &cp)) {
            p += 4;
            if (cp >= 0xD800u && cp <= 0xDBFFu) {
              unsigned int low = 0;
              if (p[0] == '\\' && p[1] == 'u' && parse_hex4(p + 2, &low) &&
                  low >= 0xDC00u && low <= 0xDFFFu) {
                p += 6;
                cp = 0x10000u + (((cp - 0xD800u) << 10) | (low - 0xDC00u));
              } else {
                cp = 0xFFFDu;
              }
            } else if (cp >= 0xDC00u && cp <= 0xDFFFu) {
              cp = 0xFFFDu;
            }
            len = encode_utf8(cp, buf);
          } else {
            buf[0] = 'u';
          }
          break;
        }
        default: buf[0] = esc; break;
      }
    } else {
      unsigned char ub = (unsigned char)ch;
      buf[0] = ch;
      size_t expected = 1;
      if ((ub & 0xE0u) == 0xC0u) {
        expected = 2;
      } else if ((ub & 0xF0u) == 0xE0u) {
        expected = 3;
      } else if ((ub & 0xF8u) == 0xF0u) {
        expected = 4;
      }
      if (expected > 1) {
        int valid = 1;
        for (size_t i = 0; i + 1 < expected; i++) {
          unsigned char cb = (unsigned char)p[i];
          if (cb == 0 || cb == '"' || (cb & 0xC0u) != 0x80u) {
            valid = 0;
            break;
          }
          buf[i + 1] = (char)cb;
        }
        if (valid) {
          p += expected - 1;
          len = expected;
        }
      }
    }

    if (!truncated && out && out_size > 0) {
      if (idx < out_size && (out_size - 1 - idx) >= len) {
        for (size_t i = 0; i < len; i++) {
          out[idx++] = buf[i];
        }
      } else {
        truncated = 1;
      }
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

static const char *parse_leaf_item_object(const char *p, TraySubmenuItem *item) {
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
      // Unknown fields (including nested "items" arrays) are skipped to enforce 1-level depth.
      p = skip_json_value(p);
    }
    if (!p) return NULL;
  }
  return p;
}

static const char *parse_item_object(const char *p, TrayItem *item, TrayState *state) {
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
      else if (strcmp(val, "submenu") == 0) item->is_submenu = 1;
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
    } else if (strcmp(key, "items") == 0 && *p == '[' && state) {
      p++;
      item->child_offset = state->submenu_item_count;
      item->child_count = 0;
      while (*p) {
        p = skip_ws(p);
        if (*p == ']') { p++; break; }
        if (*p == ',') { p++; continue; }
        if (*p == '{' &&
            item->child_count < MAX_SUBMENU_ITEMS &&
            state->submenu_item_count < MAX_SUBMENU_TOTAL_ITEMS) {
          p = parse_leaf_item_object(p, &state->submenu_items[state->submenu_item_count]);
          if (!p) return NULL;
          state->submenu_item_count++;
          item->child_count++;
        } else {
          p = skip_json_value(p);
          if (!p) return NULL;
        }
      }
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
    } else if (strcmp(key, "remoteInputActive") == 0) {
      next->remote_input_active = (strncmp(p, "true", 4) == 0) ? 1 : 0;
      p = skip_json_value(p);
    } else if (strcmp(key, "items") == 0 && *p == '[') {
      p++;
      while (*p) {
        p = skip_ws(p);
        if (*p == ']') { p++; break; }
        if (*p == ',') { p++; continue; }
        if (*p == '{' && next->item_count < MAX_MENU_ITEMS) {
          p = parse_item_object(p, &next->items[next->item_count], next);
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

#endif // AIRBRIDGE_TRAY_PROTOCOL_H
