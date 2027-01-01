import type { Transition } from 'framer-motion';

export const AB_EASE = [0.16, 1, 0.3, 1] as const;

export const AB_MODAL_PANEL_TRANSITION: Transition = {
  duration: 0.22,
  ease: AB_EASE,
};

export const AB_MODAL_BACKDROP_TRANSITION: Transition = {
  duration: 0.18,
  ease: AB_EASE,
};

export const AB_TAB_PANEL_TRANSITION: Transition = {
  duration: 0.18,
  ease: AB_EASE,
};

export const AB_DRAWER_TRANSITION: Transition = {
  duration: 0.22,
  ease: AB_EASE,
};
