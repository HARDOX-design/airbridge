import { useCallback, useId, useState } from 'react';
import type { MouseEvent } from 'react';

export interface DisclosureTriggerOverrides {
  onClick?: (event: MouseEvent<HTMLButtonElement>) => void;
}

export interface DisclosureTriggerProps {
  type: 'button';
  'aria-expanded': boolean;
  'aria-controls'?: string;
  onClick: (event: MouseEvent<HTMLButtonElement>) => void;
}

export interface DisclosurePanelProps {
  id: string;
}

export interface GetDisclosureTriggerPropsOptions {
  isOpen: boolean;
  panelId: string;
  onToggle: () => void;
  onClick?: (event: MouseEvent<HTMLButtonElement>) => void;
}

export function getDisclosureTriggerProps({
  isOpen,
  panelId,
  onToggle,
  onClick,
}: GetDisclosureTriggerPropsOptions): DisclosureTriggerProps {
  return {
    type: 'button',
    'aria-expanded': isOpen,
    'aria-controls': isOpen ? panelId : undefined,
    onClick: (event: MouseEvent<HTMLButtonElement>) => {
      onClick?.(event);
      if (!event.defaultPrevented) {
        onToggle();
      }
    },
  };
}

export function getDisclosurePanelProps(panelId: string): DisclosurePanelProps {
  return {
    id: panelId,
  };
}

export interface UseDisclosureOptions {
  isOpen?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (nextOpen: boolean) => void;
  panelId?: string;
}

export interface UseDisclosureResult {
  isOpen: boolean;
  panelId: string;
  setIsOpen: (nextOpen: boolean) => void;
  open: () => void;
  close: () => void;
  toggle: () => void;
  getTriggerProps: (overrides?: DisclosureTriggerOverrides) => DisclosureTriggerProps;
  getPanelProps: () => DisclosurePanelProps;
}

export function useDisclosure({
  isOpen: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  panelId: explicitPanelId,
}: UseDisclosureOptions = {}): UseDisclosureResult {
  const generatedId = useId();
  const panelId = explicitPanelId ?? `${generatedId}-panel`;
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const isControlled = controlledOpen !== undefined;
  const isOpen = isControlled ? controlledOpen : uncontrolledOpen;

  const setIsOpen = useCallback(
    (nextOpen: boolean) => {
      if (!isControlled) {
        setUncontrolledOpen(nextOpen);
      }
      onOpenChange?.(nextOpen);
    },
    [isControlled, onOpenChange]
  );

  const open = useCallback(() => {
    setIsOpen(true);
  }, [setIsOpen]);

  const close = useCallback(() => {
    setIsOpen(false);
  }, [setIsOpen]);

  const toggle = useCallback(() => {
    setIsOpen(!isOpen);
  }, [isOpen, setIsOpen]);

  const getTriggerProps = useCallback(
    (overrides?: DisclosureTriggerOverrides): DisclosureTriggerProps =>
      getDisclosureTriggerProps({
        isOpen,
        panelId,
        onToggle: toggle,
        onClick: overrides?.onClick,
      }),
    [isOpen, panelId, toggle]
  );

  const getPanelProps = useCallback(
    (): DisclosurePanelProps => getDisclosurePanelProps(panelId),
    [panelId]
  );

  return {
    isOpen,
    panelId,
    setIsOpen,
    open,
    close,
    toggle,
    getTriggerProps,
    getPanelProps,
  };
}
