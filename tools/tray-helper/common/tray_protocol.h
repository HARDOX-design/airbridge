#ifndef AIRBRIDGE_TRAY_PROTOCOL_H
#define AIRBRIDGE_TRAY_PROTOCOL_H

#include <stddef.h>
#include <stdio.h>
#include <string.h>

#define TRAY_PROTOCOL_VERSION 2
#define MAX_MENU_ITEMS 64
#define MAX_SUBMENU_ITEMS 16
#define MAX_SUBMENU_TOTAL_ITEMS 128
#define MAX_TEXT_LEN 256
#define MAX_ID_LEN 64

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

static void emit_ready(const char *backend) {
  if (!backend || !backend[0]) return;
  printf("{\"type\":\"ready\",\"backend\":\"");
  for (const char *p = backend; *p; p++) {
    if (*p == '"' || *p == '\\') putchar('\\');
    putchar(*p);
  }
  printf("\",\"protocolVersion\":%d,\"capabilities\":{\"submenu\":true}}\n",
         TRAY_PROTOCOL_VERSION);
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
