import { io } from 'socket.io-client';
import { API_URL } from './api.js';
import { getToken } from './auth.js';

let socket;
let channelSubscription;

export function getSocket() {
  if (!socket) socket = io(`${API_URL}/channel`, { autoConnect: false, transports: ['websocket'] });
  socket.auth = { token: getToken() };
  if (!socket.connected) socket.connect();
  return socket;
}

export function closeSocket() {
  socket?.disconnect();
  socket = undefined;
  channelSubscription = undefined;
}

export function subscribeChannel(communityId, channelId, handlers = {}) {
  const community = Number(communityId);
  const channel = Number(channelId);
  const target = getSocket();
  const subscription = { target, community, channel };
  channelSubscription = subscription;
  let active = true;
  const isCurrent = () => active && channelSubscription === subscription;
  const matches = event => isCurrent() && Number(event?.communityId) === community && Number(event?.channelId) === channel;
  const leave = () => {
    if (target.connected) target.emit('leave:channel', { channelId: channel });
  };
  const join = () => {
    if (!isCurrent() || !target.connected) return;
    target.emit('join:channel', { communityId: community, channelId: channel }, result => {
      if (!isCurrent()) {
        // The server may finish its asynchronous membership check after cleanup.
        // Do not remove a newer subscription to the very same channel.
        if (result?.ok && !(channelSubscription?.target === target && channelSubscription.channel === channel)) leave();
        return;
      }
      if (result?.ok) handlers.onJoined?.();
      else handlers.onError?.(result?.code === 'FORBIDDEN' ? 'Нет доступа к каналу' : 'Не удалось подключиться к каналу');
    });
  };
  const disconnected = () => { if (isCurrent()) handlers.onDisconnected?.(); };
  const created = event => { if (matches(event)) handlers.onCreated?.(event.message); };
  const updated = event => { if (matches(event)) handlers.onUpdated?.(event.message); };
  const deleted = event => { if (matches(event)) handlers.onDeleted?.(event.messageId); };
  target.on('connect', join);
  target.on('disconnect', disconnected);
  target.on('connect_error', disconnected);
  target.on('message:created', created);
  target.on('message:updated', updated);
  target.on('message:deleted', deleted);
  if (target.connected) join();
  return () => {
    active = false;
    if (channelSubscription === subscription) {
      channelSubscription = undefined;
      leave();
    }
    target.off('connect', join);
    target.off('disconnect', disconnected);
    target.off('connect_error', disconnected);
    target.off('message:created', created);
    target.off('message:updated', updated);
    target.off('message:deleted', deleted);
  };
}

export function subscribeCommunity(communityId, handlers = {}) {
  const current = Number(communityId);
  if (!Number.isInteger(current)) return () => {};
  const target = getSocket();
  const join = () => target.emit('join:community', { communityId: current });
  const onPresence = event => handlers.onPresence?.(event);
  const onChannels = event => Number(event?.communityId) === current && handlers.onChannels?.();
  const onMembers = event => Number(event?.communityId) === current && handlers.onMembers?.();
  const onUpdated = event => Number(event?.id) === current && handlers.onUpdated?.(event);
  const onDeleted = event => Number(event?.communityId) === current && handlers.onDeleted?.();
  target.on('connect', join);
  target.on('presence:update', onPresence);
  target.on('channels:changed', onChannels);
  target.on('members:changed', onMembers);
  target.on('community:updated', onUpdated);
  target.on('community:deleted', onDeleted);
  if (target.connected) join();
  return () => {
    target.emit('leave:community', { communityId: current });
    target.off('connect', join);
    target.off('presence:update', onPresence);
    target.off('channels:changed', onChannels);
    target.off('members:changed', onMembers);
    target.off('community:updated', onUpdated);
    target.off('community:deleted', onDeleted);
  };
}
