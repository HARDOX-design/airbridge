#include <assert.h>
#include <stdio.h>
#include <string.h>

#include "tray_protocol.h"

static void assert_parse_str(const char *json_str, const char *expected) {
  char out[MAX_TEXT_LEN];
  memset(out, 0xAA, sizeof(out));
  const char *end = parse_json_string(json_str, out, sizeof(out));
  assert(end != NULL);
  if (strcmp(out, expected) != 0) {
    fprintf(stderr, "FAIL: input=%s expected=\"%s\" got=\"%s\"\n", json_str, expected, out);
    assert(0);
  }
}

static void assert_valid_utf8(const char *s) {
  const unsigned char *p = (const unsigned char *)s;
  while (*p) {
    if (*p <= 0x7Fu) {
      p += 1;
    } else if ((*p & 0xE0u) == 0xC0u) {
      assert((p[1] & 0xC0u) == 0x80u);
      p += 2;
    } else if ((*p & 0xF0u) == 0xE0u) {
      assert((p[1] & 0xC0u) == 0x80u);
      assert((p[2] & 0xC0u) == 0x80u);
      p += 3;
    } else if ((*p & 0xF8u) == 0xF0u) {
      assert((p[1] & 0xC0u) == 0x80u);
      assert((p[2] & 0xC0u) == 0x80u);
      assert((p[3] & 0xC0u) == 0x80u);
      p += 4;
    } else {
      fprintf(stderr, "FAIL: invalid UTF-8 lead byte 0x%02x\n", *p);
      assert(0);
    }
  }
}

static void test_html_and_basic_escapes(void) {
  assert_parse_str("\"Alice \\u0026 Bob \\u003cStudio\\u003e\"", "Alice & Bob <Studio>");
  assert_parse_str("\"\\u0026\\u003C\\u003E\"", "&<>");
  assert_parse_str("\"a\\bb\\fc\\nd\\re\\tf\\\"g\\\\h\\/i\"", "a\bb\fc\nd\re\tf\"g\\h/i");
}

static void test_non_ascii_bmp_escapes(void) {
  // 2-byte UTF-8: U+00E9 (é), U+00A9 (©)
  assert_parse_str("\"Caf\\u00e9 \\u00E9 \\u00a9\"", "Caf\xC3\xA9 \xC3\xA9 \xC2\xA9");
  // 3-byte UTF-8: U+2014 (—), U+4E2D (中), U+6587 (文), U+2603 (☃)
  assert_parse_str("\"A\\u2014B \\u4e2d\\u6587 \\u2603\"",
                   "A\xE2\x80\x94" "B \xE4\xB8\xAD\xE6\x96\x87 \xE2\x98\x83");
}

static void test_surrogate_pairs(void) {
  // U+1F600 (😀): \uD83D\uDE00 -> F0 9F 98 80
  assert_parse_str("\"Hi \\uD83D\\uDE00!\"", "Hi \xF0\x9F\x98\x80!");
  // Lowercase hex: U+1F4F1 (📱): \ud83d\udcf1 -> F0 9F 93 B1
  assert_parse_str("\"Ring \\ud83d\\udcf1 Pixel\"", "Ring \xF0\x9F\x93\xB1 Pixel");
  // U+1F389 (🎉): \uD83C\uDF89 -> F0 9F 8E 89
  assert_parse_str("\"\\uD83C\\uDF89\"", "\xF0\x9F\x8E\x89");
}

static void test_malformed_and_lone_surrogates(void) {
  // Lone high surrogate -> U+FFFD (EF BF BD)
  assert_parse_str("\"\\uD83D\"", "\xEF\xBF\xBD");
  // Lone high surrogate followed by non-surrogate \u0041 ('A')
  assert_parse_str("\"\\uD83D\\u0041\"", "\xEF\xBF\xBD" "A");
  // Lone low surrogate -> U+FFFD
  assert_parse_str("\"\\uDC00\"", "\xEF\xBF\xBD");
  // High surrogate followed by truncated \u
  assert_parse_str("\"\\uD83D\\u12\"", "\xEF\xBF\xBD" "u12");

  // Malformed / truncated \u sequences must never read past NUL or swallow closing quote
  assert_parse_str("\"\\u\"", "u");
  assert_parse_str("\"\\u12\"", "u12");
  assert_parse_str("\"\\u12G4\"", "u12G4");

  // Unterminated strings at NUL terminator
  assert_parse_str("\"abc\\u12", "abcu12");
  assert_parse_str("\"abc\\u", "abcu");
  assert_parse_str("\"abc\\", "abc");
}

static void test_boundary_no_utf8_split(void) {
  // 2-byte escaped char at boundary: out_size=5 holds 4 bytes + NUL.
  // "abc" (3 bytes) + "\u00e9" (2 bytes) + "x" -> must stop at "abc", not split é or append 'x'.
  {
    char out[5];
    const char *end = parse_json_string("\"abc\\u00e9x\"", out, sizeof(out));
    assert(end != NULL && *end == '\0');
    assert(strcmp(out, "abc") == 0);
    assert_valid_utf8(out);
  }
  // 3-byte escaped char at boundary: out_size=5 holds 4 bytes + NUL.
  // "ab" (2 bytes) + "\u2014" (3 bytes) -> stops at "ab".
  {
    char out[5];
    const char *end = parse_json_string("\"ab\\u2014z\"", out, sizeof(out));
    assert(end != NULL && *end == '\0');
    assert(strcmp(out, "ab") == 0);
    assert_valid_utf8(out);
  }
  // 4-byte surrogate pair at boundary: out_size=5 holds 4 bytes + NUL.
  // "a" (1 byte) + "\uD83D\uDE00" (4 bytes) -> stops at "a".
  {
    char out[5];
    const char *end = parse_json_string("\"a\\uD83D\\uDE00!\"", out, sizeof(out));
    assert(end != NULL && *end == '\0');
    assert(strcmp(out, "a") == 0);
    assert_valid_utf8(out);
  }
  // Exact fit for 4-byte surrogate pair: out_size=6 holds 5 bytes + NUL ("a" + 4 bytes).
  {
    char out[6];
    const char *end = parse_json_string("\"a\\uD83D\\uDE00!\"", out, sizeof(out));
    assert(end != NULL && *end == '\0');
    assert(strcmp(out, "a\xF0\x9F\x98\x80") == 0);
    assert_valid_utf8(out);
  }
  // Raw multi-byte UTF-8 at boundary must also never split.
  {
    char out[5];
    const char *end = parse_json_string("\"abc\xC3\xA9z\"", out, sizeof(out));
    assert(end != NULL && *end == '\0');
    assert(strcmp(out, "abc") == 0);
    assert_valid_utf8(out);
  }
  // MAX_TEXT_LEN boundary test: 254 'a' bytes + 3-byte "\u2014" (total 257 > 255 usable bytes).
  {
    char json[512];
    size_t pos = 0;
    json[pos++] = '"';
    for (int i = 0; i < 254; i++) {
      json[pos++] = 'a';
    }
    memcpy(json + pos, "\\u2014tail\"", 11);
    pos += 11;
    json[pos] = '\0';

    char out[MAX_TEXT_LEN];
    const char *end = parse_json_string(json, out, sizeof(out));
    assert(end != NULL && *end == '\0');
    assert(strlen(out) == 254);
    assert_valid_utf8(out);
  }
}

static void test_parse_command_end_to_end(void) {
  const char *line =
      "{\"type\":\"update\",\"tooltip\":\"AirBridge \\u2014 1 peer\","
      "\"items\":["
      "{\"type\":\"item\",\"id\":\"peer:ring:dev_1\","
      "\"label\":\"Ring Alice \\u0026 Bob \\u003cPixel\\u003e \\uD83D\\uDCF1\",\"enabled\":true},"
      "{\"type\":\"checkbox\",\"id\":\"toggle_room_clipboard\","
      "\"label\":\"Room & Clipboard <Sync>\",\"enabled\":true,\"checked\":true}"
      "]}";

  TrayState state;
  char cmd_type[32];
  int ok = parse_command(line, &state, cmd_type, sizeof(cmd_type));
  assert(ok == 1);
  assert(strcmp(cmd_type, "update") == 0);
  assert(strcmp(state.tooltip, "AirBridge \xE2\x80\x94 1 peer") == 0);
  assert(state.item_count == 2);
  assert(state.remote_input_active == 0);
  assert(strcmp(state.items[0].id, "peer:ring:dev_1") == 0);
  assert(strcmp(state.items[0].label, "Ring Alice & Bob <Pixel> \xF0\x9F\x93\xB1") == 0);
  assert(state.items[0].enabled == 1);
  assert(strcmp(state.items[1].label, "Room & Clipboard <Sync>") == 0);
  assert(state.items[1].is_checkbox == 1);
  assert(state.items[1].checked == 1);

  // Reference emit helpers to prevent -Wunused-function warnings under -Werror.
  (void)emit_json_raw;
  (void)emit_ready;
  (void)emit_ready_with_caps;
  (void)emit_capabilities;
  (void)emit_action;
}

static void test_v3_remote_input_active_and_v2_compat(void) {
  assert(TRAY_PROTOCOL_VERSION == 4);

  // v3 update with remoteInputActive=true and revoke_remote_input action
  {
    const char *line =
        "{\"type\":\"update\",\"tooltip\":\"AirBridge - Remote Control Active\","
        "\"remoteInputActive\":true,"
        "\"items\":[{\"type\":\"item\",\"id\":\"revoke_remote_input\","
        "\"label\":\"Revoke Remote Control\",\"enabled\":true}]}";
    TrayState state;
    char cmd_type[32];
    int ok = parse_command(line, &state, cmd_type, sizeof(cmd_type));
    assert(ok == 1);
    assert(strcmp(cmd_type, "update") == 0);
    assert(state.remote_input_active == 1);
    assert(state.item_count == 1);
    assert(strcmp(state.items[0].id, "revoke_remote_input") == 0);
    assert(strcmp(state.items[0].label, "Revoke Remote Control") == 0);
    assert(state.items[0].enabled == 1);
  }

  // v3 update with remoteInputActive=false
  {
    const char *line =
        "{\"type\":\"update\",\"tooltip\":\"AirBridge\",\"remoteInputActive\":false,\"items\":[]}";
    TrayState state;
    char cmd_type[32];
    int ok = parse_command(line, &state, cmd_type, sizeof(cmd_type));
    assert(ok == 1);
    assert(state.remote_input_active == 0);
  }

  // v2 update omitting remoteInputActive defaults to 0
  {
    const char *line =
        "{\"type\":\"update\",\"tooltip\":\"AirBridge\",\"items\":[]}";
    TrayState state;
    state.remote_input_active = 1;
    char cmd_type[32];
    int ok = parse_command(line, &state, cmd_type, sizeof(cmd_type));
    assert(ok == 1);
    assert(state.remote_input_active == 0);
  }
}

int main(void) {
  test_html_and_basic_escapes();
  test_non_ascii_bmp_escapes();
  test_surrogate_pairs();
  test_malformed_and_lone_surrogates();
  test_boundary_no_utf8_split();
  test_parse_command_end_to_end();
  test_v3_remote_input_active_and_v2_compat();
  printf("tray_protocol_test: all tests passed\n");
  return 0;
}
