// Native macOS menu bar tray helper for AirBridge (NSStatusBar + NSMenu).
// Communicates with server/lib/trayController.js using NDJSON over stdin/stdout.
// Build: clang -fobjc-arc -O2 -Wall -Wextra -framework Cocoa -framework Carbon -o airbridge-tray airbridge-tray.m

#import <Carbon/Carbon.h>
#import <Cocoa/Cocoa.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static const OSType kAirBridgeHotKeySignature = 'ABRG';
static const UInt32 kAirBridgeRevokeHotKeyId = 1;

static void emitJsonLine(NSDictionary *payload) {
  NSError *err = nil;
  NSData *data = [NSJSONSerialization dataWithJSONObject:payload
                                                 options:0
                                                   error:&err];
  if (!data || err) {
    return;
  }
  fwrite(data.bytes, 1, data.length, stdout);
  fputc('\n', stdout);
  fflush(stdout);
}

static NSImage *createAirBridgeIcon(BOOL activeBadge) {
  NSSize size = NSMakeSize(18.0, 18.0);
  NSImage *image = [NSImage imageWithSize:size
                                  flipped:YES
                           drawingHandler:^BOOL(NSRect dstRect) {
                             (void)dstRect;
                             if (activeBadge) {
                               [[NSColor labelColor] setFill];
                             } else {
                               [[NSColor blackColor] setFill];
                             }

                             // Exact AirBridge emblem from docs/brand/airbridge-emblem.svg (viewBox 0 0 1000 1000).
                             const CGFloat s = 15.0 / 680.0;
                             const CGFloat ox = 9.0 - 500.0 * s;
                             const CGFloat oy = 9.0 - 500.0 * s;
                             NSPoint (^pt)(CGFloat, CGFloat) = ^NSPoint(CGFloat x, CGFloat y) {
                               return NSMakePoint(ox + x * s, oy + y * s);
                             };

                             NSBezierPath *left = [NSBezierPath bezierPath];
                             [left moveToPoint:pt(160, 290)];
                             [left curveToPoint:pt(225, 225) controlPoint1:pt(160, 245) controlPoint2:pt(185, 225)];
                             [left lineToPoint:pt(425, 272)];
                             [left curveToPoint:pt(470, 325) controlPoint1:pt(455, 278) controlPoint2:pt(470, 295)];
                             [left lineToPoint:pt(470, 435)];
                             [left curveToPoint:pt(385, 470) controlPoint1:pt(440, 448) controlPoint2:pt(412, 460)];
                             [left lineToPoint:pt(385, 390)];
                             [left curveToPoint:pt(355, 352) controlPoint1:pt(385, 370) controlPoint2:pt(375, 358)];
                             [left lineToPoint:pt(270, 330)];
                             [left curveToPoint:pt(245, 358) controlPoint1:pt(250, 325) controlPoint2:pt(245, 338)];
                             [left lineToPoint:pt(245, 642)];
                             [left curveToPoint:pt(270, 670) controlPoint1:pt(245, 662) controlPoint2:pt(250, 675)];
                             [left lineToPoint:pt(355, 648)];
                             [left curveToPoint:pt(385, 610) controlPoint1:pt(375, 642) controlPoint2:pt(385, 630)];
                             [left lineToPoint:pt(385, 530)];
                             [left curveToPoint:pt(470, 510) controlPoint1:pt(412, 520) controlPoint2:pt(440, 512)];
                             [left lineToPoint:pt(470, 675)];
                             [left curveToPoint:pt(425, 728) controlPoint1:pt(470, 705) controlPoint2:pt(455, 722)];
                             [left lineToPoint:pt(225, 775)];
                             [left curveToPoint:pt(160, 710) controlPoint1:pt(185, 775) controlPoint2:pt(160, 755)];
                             [left closePath];
                             [left fill];

                             NSBezierPath *right = [NSBezierPath bezierPath];
                             [right moveToPoint:pt(840, 290)];
                             [right curveToPoint:pt(775, 225) controlPoint1:pt(840, 245) controlPoint2:pt(815, 225)];
                             [right lineToPoint:pt(575, 272)];
                             [right curveToPoint:pt(530, 325) controlPoint1:pt(545, 278) controlPoint2:pt(530, 295)];
                             [right lineToPoint:pt(530, 435)];
                             [right curveToPoint:pt(615, 470) controlPoint1:pt(560, 448) controlPoint2:pt(588, 460)];
                             [right lineToPoint:pt(615, 390)];
                             [right curveToPoint:pt(645, 352) controlPoint1:pt(615, 370) controlPoint2:pt(625, 358)];
                             [right lineToPoint:pt(730, 330)];
                             [right curveToPoint:pt(755, 358) controlPoint1:pt(750, 325) controlPoint2:pt(755, 338)];
                             [right lineToPoint:pt(755, 642)];
                             [right curveToPoint:pt(730, 670) controlPoint1:pt(755, 662) controlPoint2:pt(750, 675)];
                             [right lineToPoint:pt(645, 648)];
                             [right curveToPoint:pt(615, 610) controlPoint1:pt(625, 642) controlPoint2:pt(615, 630)];
                             [right lineToPoint:pt(615, 530)];
                             [right curveToPoint:pt(530, 510) controlPoint1:pt(588, 520) controlPoint2:pt(560, 512)];
                             [right lineToPoint:pt(530, 675)];
                             [right curveToPoint:pt(575, 728) controlPoint1:pt(530, 705) controlPoint2:pt(545, 722)];
                             [right lineToPoint:pt(775, 775)];
                             [right curveToPoint:pt(840, 710) controlPoint1:pt(815, 775) controlPoint2:pt(840, 755)];
                             [right closePath];
                             [right fill];

                             if (activeBadge) {
                               NSBezierPath *ring =
                                   [NSBezierPath bezierPathWithOvalInRect:NSMakeRect(10.5, 0.5, 7.0, 7.0)];
                               [[NSColor windowBackgroundColor] setFill];
                               [ring fill];

                               NSBezierPath *dot =
                                   [NSBezierPath bezierPathWithOvalInRect:NSMakeRect(11.5, 1.5, 5.0, 5.0)];
                               [[NSColor systemRedColor] setFill];
                               [dot fill];
                             }

                             return YES;
                           }];
  [image setTemplate:!activeBadge];
  return image;
}

static OSStatus airbridgeHotKeyHandler(
    EventHandlerCallRef nextHandler,
    EventRef theEvent,
    void *userData) {
  (void)nextHandler;
  (void)userData;
  EventHotKeyID hotKeyID;
  OSStatus status = GetEventParameter(
      theEvent,
      kEventParamDirectObject,
      typeEventHotKeyID,
      NULL,
      sizeof(hotKeyID),
      NULL,
      &hotKeyID);
  if (status == noErr &&
      hotKeyID.signature == kAirBridgeHotKeySignature &&
      hotKeyID.id == kAirBridgeRevokeHotKeyId) {
    emitJsonLine(@{@"type" : @"action", @"id" : @"revoke_remote_input"});
    return noErr;
  }
  return eventNotHandledErr;
}

@interface AirBridgeTrayDelegate : NSObject <NSApplicationDelegate>
@property(nonatomic, strong) NSStatusItem *statusItem;
@property(nonatomic, strong) NSMenu *menu;
@property(nonatomic, strong) NSImage *defaultIcon;
@property(nonatomic, strong) NSImage *activeIcon;
@property(nonatomic, assign) EventHandlerRef hotKeyHandlerRef;
@property(nonatomic, assign) EventHotKeyRef hotKeyRef;
@property(nonatomic, assign) BOOL hotKeyHandlerInstalled;
@property(nonatomic, assign) BOOL hotKeyFallbackReported;
@end

@implementation AirBridgeTrayDelegate

- (void)unregisterRevokeHotKey {
  if (self.hotKeyRef) {
    UnregisterEventHotKey(self.hotKeyRef);
    self.hotKeyRef = NULL;
  }
}

- (void)syncGlobalRevokeHotKey:(BOOL)remoteInputActive {
  if (!self.hotKeyHandlerInstalled) {
    return;
  }
  if (remoteInputActive) {
    if (!self.hotKeyRef) {
      EventHotKeyID hotKeyID;
      hotKeyID.signature = kAirBridgeHotKeySignature;
      hotKeyID.id = kAirBridgeRevokeHotKeyId;
      EventHotKeyRef ref = NULL;
      OSStatus status = RegisterEventHotKey(
          kVK_ANSI_R,
          cmdKey | optionKey | shiftKey,
          hotKeyID,
          GetApplicationEventTarget(),
          0,
          &ref);
      if (status == noErr && ref) {
        self.hotKeyRef = ref;
        if (self.hotKeyFallbackReported) {
          self.hotKeyFallbackReported = NO;
          emitJsonLine(@{
            @"type" : @"capabilities",
            @"protocolVersion" : @3,
            @"capabilities" : @{
              @"submenu" : @YES,
              @"globalRevokeHotkey" : @YES,
              @"statusBadge" : @YES
            }
          });
        }
      } else if (!self.hotKeyFallbackReported) {
        self.hotKeyFallbackReported = YES;
        emitJsonLine(@{
          @"type" : @"capabilities",
          @"protocolVersion" : @3,
          @"capabilities" : @{
            @"submenu" : @YES,
            @"globalRevokeHotkey" : @NO,
            @"statusBadge" : @YES
          }
        });
      }
    }
  } else {
    [self unregisterRevokeHotKey];
  }
}

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
  (void)notification;
  NSStatusBar *bar = [NSStatusBar systemStatusBar];
  if (!bar) {
    emitJsonLine(@{@"type" : @"unavailable", @"reason" : @"NSStatusBar unavailable"});
    [NSApp terminate:nil];
    return;
  }

  self.statusItem = [bar statusItemWithLength:NSVariableStatusItemLength];
  if (!self.statusItem || !self.statusItem.button) {
    emitJsonLine(@{@"type" : @"unavailable", @"reason" : @"Failed to create NSStatusItem"});
    [NSApp terminate:nil];
    return;
  }

  self.defaultIcon = createAirBridgeIcon(NO);
  self.activeIcon = createAirBridgeIcon(YES);
  self.statusItem.button.image = self.defaultIcon;
  self.statusItem.button.toolTip = @"AirBridge";
  self.menu = [[NSMenu alloc] initWithTitle:@"AirBridge"];
  self.menu.autoenablesItems = NO;
  self.statusItem.menu = self.menu;

  EventTypeSpec eventType;
  eventType.eventClass = kEventClassKeyboard;
  eventType.eventKind = kEventHotKeyPressed;
  EventHandlerRef handlerRef = NULL;
  OSStatus handlerStatus = InstallApplicationEventHandler(
      &airbridgeHotKeyHandler, 1, &eventType, NULL, &handlerRef);
  if (handlerStatus == noErr && handlerRef) {
    self.hotKeyHandlerRef = handlerRef;
    self.hotKeyHandlerInstalled = YES;
  } else {
    self.hotKeyHandlerInstalled = NO;
  }

  emitJsonLine(@{
    @"type" : @"ready",
    @"backend" : @"nsstatusbar",
    @"protocolVersion" : @3,
    @"capabilities" : @{
      @"submenu" : @YES,
      @"globalRevokeHotkey" : @(self.hotKeyHandlerInstalled),
      @"statusBadge" : @YES
    }
  });
  [self startStdinReader];
}

- (void)applicationWillTerminate:(NSNotification *)notification {
  (void)notification;
  [self unregisterRevokeHotKey];
  if (self.hotKeyHandlerRef) {
    RemoveEventHandler(self.hotKeyHandlerRef);
    self.hotKeyHandlerRef = NULL;
  }
}

- (void)handleMenuItemClick:(NSMenuItem *)sender {
  NSString *actionId = sender.representedObject;
  if ([actionId isKindOfClass:[NSString class]] && actionId.length > 0) {
    emitJsonLine(@{@"type" : @"action", @"id" : actionId});
  }
}

- (NSMenuItem *)buildLeafMenuItem:(NSDictionary *)item {
  NSString *kind = item[@"type"];
  if ([kind isKindOfClass:[NSString class]] && [kind isEqualToString:@"separator"]) {
    return [NSMenuItem separatorItem];
  }
  if ([kind isKindOfClass:[NSString class]] && [kind isEqualToString:@"submenu"]) {
    // Enforce one-level submenu depth limit.
    return nil;
  }

  NSString *label = item[@"label"];
  if (![label isKindOfClass:[NSString class]] || label.length == 0) {
    return nil;
  }

  BOOL enabled = item[@"enabled"] ? [item[@"enabled"] boolValue] : YES;
  NSString *actionId = item[@"id"];
  SEL action = (enabled && [actionId isKindOfClass:[NSString class]] && actionId.length > 0)
                   ? @selector(handleMenuItemClick:)
                   : NULL;

  NSMenuItem *menuItem = [[NSMenuItem alloc] initWithTitle:label
                                                    action:action
                                             keyEquivalent:@""];
  menuItem.target = self;
  menuItem.enabled = enabled;
  if ([actionId isKindOfClass:[NSString class]]) {
    menuItem.representedObject = actionId;
  }
  if ([kind isKindOfClass:[NSString class]] && [kind isEqualToString:@"checkbox"]) {
    BOOL checked = item[@"checked"] ? [item[@"checked"] boolValue] : NO;
    menuItem.state = checked ? NSControlStateValueOn : NSControlStateValueOff;
  }
  return menuItem;
}

- (void)applyUpdate:(NSDictionary *)cmd {
  NSString *tooltip = cmd[@"tooltip"];
  if ([tooltip isKindOfClass:[NSString class]]) {
    self.statusItem.button.toolTip = tooltip;
  }

  BOOL remoteInputActive = [cmd[@"remoteInputActive"] boolValue];
  if (self.statusItem && self.statusItem.button) {
    self.statusItem.button.image = remoteInputActive ? self.activeIcon : self.defaultIcon;
  }
  [self syncGlobalRevokeHotKey:remoteInputActive];

  NSArray *items = cmd[@"items"];
  if (![items isKindOfClass:[NSArray class]]) {
    return;
  }

  NSMenu *nextMenu = [[NSMenu alloc] initWithTitle:@"AirBridge"];
  nextMenu.autoenablesItems = NO;

  for (id rawItem in items) {
    if (![rawItem isKindOfClass:[NSDictionary class]]) {
      continue;
    }
    NSDictionary *item = (NSDictionary *)rawItem;
    NSString *kind = item[@"type"];
    if ([kind isKindOfClass:[NSString class]] && [kind isEqualToString:@"submenu"]) {
      NSString *label = item[@"label"];
      if (![label isKindOfClass:[NSString class]] || label.length == 0) {
        continue;
      }
      BOOL enabled = item[@"enabled"] ? [item[@"enabled"] boolValue] : YES;
      NSMenuItem *parentItem = [[NSMenuItem alloc] initWithTitle:label
                                                          action:NULL
                                                   keyEquivalent:@""];
      parentItem.enabled = enabled;

      NSMenu *subMenu = [[NSMenu alloc] initWithTitle:label];
      subMenu.autoenablesItems = NO;
      NSArray *childItems = item[@"items"];
      if ([childItems isKindOfClass:[NSArray class]]) {
        NSUInteger added = 0;
        for (id rawChild in childItems) {
          if (added >= 16) {
            break;
          }
          if (![rawChild isKindOfClass:[NSDictionary class]]) {
            continue;
          }
          NSMenuItem *childMenuItem = [self buildLeafMenuItem:(NSDictionary *)rawChild];
          if (childMenuItem) {
            [subMenu addItem:childMenuItem];
            added++;
          }
        }
      }
      [nextMenu setSubmenu:subMenu forItem:parentItem];
      [nextMenu addItem:parentItem];
      continue;
    }

    NSMenuItem *menuItem = [self buildLeafMenuItem:item];
    if (menuItem) {
      [nextMenu addItem:menuItem];
    }
  }

  self.menu = nextMenu;
  self.statusItem.menu = nextMenu;
}

- (void)startStdinReader {
  dispatch_async(dispatch_get_global_queue(DISPATCH_QUEUE_PRIORITY_DEFAULT, 0), ^{
    size_t bufferSize = 65536;
    char *buffer = (char *)malloc(bufferSize);
    if (!buffer) {
      return;
    }
    while (fgets(buffer, (int)bufferSize, stdin) != NULL) {
      size_t len = strlen(buffer);
      while (len > 0 && (buffer[len - 1] == '\n' || buffer[len - 1] == '\r')) {
        buffer[--len] = '\0';
      }
      if (len == 0) {
        continue;
      }
      NSData *data = [NSData dataWithBytes:buffer length:len];
      NSError *err = nil;
      id parsed = [NSJSONSerialization JSONObjectWithData:data options:0 error:&err];
      if (err || ![parsed isKindOfClass:[NSDictionary class]]) {
        continue;
      }
      NSDictionary *cmd = (NSDictionary *)parsed;
      NSString *type = cmd[@"type"];
      if (![type isKindOfClass:[NSString class]]) {
        continue;
      }
      if ([type isEqualToString:@"quit"]) {
        free(buffer);
        dispatch_async(dispatch_get_main_queue(), ^{
          [self unregisterRevokeHotKey];
          if (self.statusItem) {
            [[NSStatusBar systemStatusBar] removeStatusItem:self.statusItem];
            self.statusItem = nil;
          }
          [NSApp terminate:nil];
        });
        return;
      }
      if ([type isEqualToString:@"update"]) {
        dispatch_async(dispatch_get_main_queue(), ^{
          [self applyUpdate:cmd];
        });
      }
    }

    free(buffer);
    // Stdin closed (parent exited): clean up tray icon and exit.
    dispatch_async(dispatch_get_main_queue(), ^{
      [self unregisterRevokeHotKey];
      if (self.statusItem) {
        [[NSStatusBar systemStatusBar] removeStatusItem:self.statusItem];
        self.statusItem = nil;
      }
      [NSApp terminate:nil];
    });
  });
}

@end

int main(int argc, const char *argv[]) {
  (void)argc;
  (void)argv;
  @autoreleasepool {
    NSApplication *app = [NSApplication sharedApplication];
    [app setActivationPolicy:NSApplicationActivationPolicyAccessory];
    AirBridgeTrayDelegate *delegate = [[AirBridgeTrayDelegate alloc] init];
    [app setDelegate:delegate];
    [app run];
  }
  return 0;
}
