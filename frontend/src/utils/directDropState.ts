export interface DirectPipeOffer {
  pipeId: string;
  senderId: string;
  senderName: string;
  targetId: string;
  filename: string;
  size: number;
  contentType: string;
  expiresAt: number;
  batchId?: string;
  batchIndex?: number;
  batchTotal?: number;
}

export type DirectRole = 'idle' | 'sending' | 'incoming' | 'receiving';
export type DirectMode = 'negotiating' | 'p2p' | 'pipe' | 'done' | 'error';

export interface DirectState {
  role: DirectRole;
  mode: DirectMode;
  sessionId: string;
  peerId: string;
  peerName: string;
  filename: string;
  size: number;
  mime: string;
  transferred: number;
  speedBps: number;
  etaSecs: number;
  batchId: string;
  batchIndex: number;
  batchTotal: number;
  autoAccepted: boolean;
  error?: string;
  errorLang?: 'en';
  pipeOffer?: DirectPipeOffer;
  downloadToken?: string;
}

export const INITIAL_STATE: DirectState = {
  role: 'idle',
  mode: 'negotiating',
  sessionId: '',
  peerId: '',
  peerName: '',
  filename: '',
  size: 0,
  mime: 'application/octet-stream',
  transferred: 0,
  speedBps: 0,
  etaSecs: 0,
  batchId: '',
  batchIndex: 0,
  batchTotal: 0,
  autoAccepted: false,
};

export interface SendingStateInput {
  sessionId: string;
  peerId: string;
  peerName: string;
  filename: string;
  size: number;
  mime?: string;
  batchId?: string;
  batchIndex?: number;
  batchTotal?: number;
}

export interface PipeOfferStateInput {
  offer: DirectPipeOffer;
  peerName?: string;
  downloadToken?: string;
  role: 'receiving' | 'incoming';
  autoAccepted: boolean;
}

export interface InviteStateInput {
  sessionId: string;
  peerId: string;
  peerName?: string;
  filename?: string;
  size?: number;
  mime?: string;
  batchId?: string;
  batchIndex?: number;
  batchTotal?: number;
  role: 'receiving' | 'incoming';
  autoAccepted: boolean;
}

export function buildSendingState(input: SendingStateInput): DirectState {
  const isBatch = (input.batchTotal ?? 0) > 1;
  return {
    ...INITIAL_STATE,
    role: 'sending',
    mode: 'negotiating',
    sessionId: input.sessionId,
    peerId: input.peerId,
    peerName: input.peerName,
    filename: input.filename,
    size: input.size,
    mime: input.mime || 'application/octet-stream',
    batchId: isBatch ? (input.batchId || '') : '',
    batchIndex: isBatch ? (input.batchIndex || 0) : 0,
    batchTotal: isBatch ? (input.batchTotal || 0) : 0,
    autoAccepted: false,
  };
}

export function buildPipeOfferState(input: PipeOfferStateInput): DirectState {
  const { offer, peerName, downloadToken, role, autoAccepted } = input;
  return {
    ...INITIAL_STATE,
    role,
    mode: 'pipe',
    sessionId: offer.pipeId,
    peerId: offer.senderId,
    peerName: peerName || offer.senderName || 'LAN Device',
    filename: offer.filename,
    size: offer.size,
    mime: offer.contentType || 'application/octet-stream',
    batchId: offer.batchId || '',
    batchIndex: offer.batchIndex || 0,
    batchTotal: offer.batchTotal || 0,
    autoAccepted: role === 'receiving' ? autoAccepted : false,
    pipeOffer: offer,
    downloadToken,
  };
}

export function buildInviteState(input: InviteStateInput): DirectState {
  return {
    ...INITIAL_STATE,
    role: input.role,
    mode: 'negotiating',
    sessionId: input.sessionId,
    peerId: input.peerId,
    peerName: input.peerName || 'LAN Device',
    filename: input.filename || 'transfer.bin',
    size: Number(input.size) || 0,
    mime: input.mime || 'application/octet-stream',
    batchId: input.batchId || '',
    batchIndex: Number(input.batchIndex) || 0,
    batchTotal: Number(input.batchTotal) || 0,
    autoAccepted: input.role === 'receiving' ? input.autoAccepted : false,
  };
}
