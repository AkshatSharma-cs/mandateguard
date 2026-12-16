import { AsyncLocalStorage } from 'node:async_hooks';

const context = new AsyncLocalStorage();

export function runWithUser(userId, callback) {
  return context.run({ userId }, callback);
}

export function currentUserId() {
  return context.getStore()?.userId;
}
