package com.minekube.network.runtime.connector;

import io.netty.channel.IoHandle;
import io.netty.channel.IoHandler;
import io.netty.channel.IoHandlerContext;
import io.netty.channel.IoRegistration;
import io.netty.channel.local.LocalIoHandle;

/**
 * One event loop for local and native channels. A player's channel lives on such a loop, and Velocity
 * opens the player's backend connection (a native socket) on the same loop. From Connect's injection.
 */
final class IoHandlerWrapper implements IoHandler {
  private final IoHandler local;
  private final IoHandler sockets;
  private final NonBlocking nonBlocking = new NonBlocking();

  IoHandlerWrapper(IoHandler local, IoHandler sockets) {
    this.local = local;
    this.sockets = sockets;
  }

  @Override
  public void initialize() {
    local.initialize();
    sockets.initialize();
  }

  @Override
  public int run(IoHandlerContext context) {
    nonBlocking.base = context;
    local.run(nonBlocking);
    return sockets.run(context);
  }

  @Override
  public void prepareToDestroy() {
    local.prepareToDestroy();
    sockets.prepareToDestroy();
  }

  @Override
  public void destroy() {
    local.destroy();
    sockets.destroy();
  }

  @Override
  public IoRegistration register(IoHandle handle) throws Exception {
    return handle instanceof LocalIoHandle ? local.register(handle) : sockets.register(handle);
  }

  @Override
  public void wakeup() {
    local.wakeup();
    sockets.wakeup();
  }

  @Override
  public boolean isCompatible(Class<? extends IoHandle> type) {
    return local.isCompatible(type) || sockets.isCompatible(type);
  }

  /** The local handler must not block the loop; the socket handler does the waiting. */
  private static final class NonBlocking implements IoHandlerContext {
    private IoHandlerContext base;

    @Override
    public boolean canBlock() {
      return false;
    }

    @Override
    public long delayNanos(long currentTimeNanos) {
      return base.delayNanos(currentTimeNanos);
    }

    @Override
    public long deadlineNanos() {
      return base.deadlineNanos();
    }
  }
}
