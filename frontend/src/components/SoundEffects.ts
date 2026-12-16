// Sound effects disabled per user request: silent UI throughout the entire application
let alertsMuted = false;
let isVibrating = false;

export const SoundEffects = {
  isMuted() {
    return alertsMuted;
  },

  toggleMute() {
    this.setMuted(!alertsMuted);
    return alertsMuted;
  },

  setMuted(muted: boolean) {
    alertsMuted = muted;
    if (alertsMuted && isVibrating) {
      this.stopRinging();
    }
  },

  playTick() {},

  playSend() {},

  playSuccess() {},

  playReceive() {},

  playConnect() {},

  playChime() {},

  startRinging(onTick?: () => void) {
    if (onTick) onTick();
    if (!alertsMuted && typeof navigator !== 'undefined' && 'vibrate' in navigator) {
      isVibrating = true;
      navigator.vibrate?.([400, 200, 400, 200, 800]);
    }
  },

  stopRinging() {
    isVibrating = false;
    if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
      navigator.vibrate?.(0);
    }
  },
};
