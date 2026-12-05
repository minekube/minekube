package com.minekube.connector;

import io.netty.buffer.ByteBufAllocator;
import io.netty.channel.Channel;
import io.netty.channel.ChannelConfig;
import io.netty.channel.ChannelFuture;
import io.netty.channel.ChannelId;
import io.netty.channel.ChannelMetadata;
import io.netty.channel.ChannelPipeline;
import io.netty.channel.ChannelProgressivePromise;
import io.netty.channel.ChannelPromise;
import io.netty.channel.DefaultChannelPipeline;
import io.netty.channel.EventLoop;
import io.netty.channel.local.LocalChannel;
import io.netty.channel.local.LocalServerChannel;
import io.netty.util.Attribute;
import io.netty.util.AttributeKey;
import java.net.InetSocketAddress;
import java.net.SocketAddress;

/**
 * Local Netty channels for players that came through the connector. The platform's own channel
 * initializer runs on them as on a TCP connection; the only difference it can see is the address, which
 * is the player's, from the relay's preamble. Taken from Connect's injection ({@code ChannelWrapper},
 * {@code LocalServerChannelWrapper}), which took it from Geyser and Floodgate.
 */
public final class PlayerChannels {
  private PlayerChannels() {}

  /** The client end of a session, which the connector opens toward the platform. */
  static final class SessionChannel extends LocalChannel {
    final InetSocketAddress client;

    SessionChannel(InetSocketAddress client) {
      this.client = client;
    }
  }

  /** The platform's server channel for connector sessions; bind it to a {@code LocalAddress}. */
  public static final class ServerChannel extends LocalServerChannel {
    @Override
    protected LocalChannel newLocalChannel(LocalChannel peer) {
      if (peer instanceof SessionChannel session) return new PlayerChannel(this, peer, session.client);
      return super.newLocalChannel(peer);
    }
  }

  /** The platform's end of a session: a local channel whose pipeline hands out a {@link Wrapper}. */
  static final class PlayerChannel extends LocalChannel {
    // Set from the super constructor through newChannelPipeline, so it has no initializer of its own.
    private Wrapper wrapper;

    PlayerChannel(LocalServerChannel parent, LocalChannel peer, InetSocketAddress client) {
      super(parent, peer);
      wrapper.client = client;
    }

    @Override
    protected DefaultChannelPipeline newChannelPipeline() {
      wrapper = new Wrapper(this);
      return new Pipeline(wrapper);
    }
  }

  private static final class Pipeline extends DefaultChannelPipeline {
    Pipeline(Channel channel) {
      super(channel);
    }
  }

  /** What handlers see as their channel: the local channel with the player's address. */
  static final class Wrapper implements Channel {
    private final Channel source;
    volatile InetSocketAddress client;

    Wrapper(Channel source) {
      this.source = source;
    }

    @Override public SocketAddress remoteAddress() { return client != null ? client : source.remoteAddress(); }
    @Override public SocketAddress localAddress() { return source.localAddress(); }
    @Override public ChannelId id() { return source.id(); }
    @Override public EventLoop eventLoop() { return source.eventLoop(); }
    @Override public Channel parent() { return source.parent(); }
    @Override public ChannelConfig config() { return source.config(); }
    @Override public boolean isOpen() { return source.isOpen(); }
    @Override public boolean isRegistered() { return source.isRegistered(); }
    @Override public boolean isActive() { return source.isActive(); }
    @Override public ChannelMetadata metadata() { return source.metadata(); }
    @Override public ChannelFuture closeFuture() { return source.closeFuture(); }
    @Override public boolean isWritable() { return source.isWritable(); }
    @Override public long bytesBeforeUnwritable() { return source.bytesBeforeUnwritable(); }
    @Override public long bytesBeforeWritable() { return source.bytesBeforeWritable(); }
    @Override public Unsafe unsafe() { return source.unsafe(); }
    @Override public ChannelPipeline pipeline() { return source.pipeline(); }
    @Override public ByteBufAllocator alloc() { return source.alloc(); }
    @Override public ChannelFuture bind(SocketAddress address) { return source.bind(address); }
    @Override public ChannelFuture connect(SocketAddress address) { return source.connect(address); }
    @Override public ChannelFuture connect(SocketAddress address, SocketAddress local) { return source.connect(address, local); }
    @Override public ChannelFuture disconnect() { return source.disconnect(); }
    @Override public ChannelFuture close() { return source.close(); }
    @Override public ChannelFuture deregister() { return source.deregister(); }
    @Override public ChannelFuture bind(SocketAddress address, ChannelPromise promise) { return source.bind(address, promise); }
    @Override public ChannelFuture connect(SocketAddress address, ChannelPromise promise) { return source.connect(address, promise); }
    @Override public ChannelFuture connect(SocketAddress address, SocketAddress local, ChannelPromise promise) { return source.connect(address, local, promise); }
    @Override public ChannelFuture disconnect(ChannelPromise promise) { return source.disconnect(promise); }
    @Override public ChannelFuture close(ChannelPromise promise) { return source.close(promise); }
    @Override public ChannelFuture deregister(ChannelPromise promise) { return source.deregister(promise); }
    @Override public Channel read() { source.read(); return this; }
    @Override public ChannelFuture write(Object message) { return source.write(message); }
    @Override public ChannelFuture write(Object message, ChannelPromise promise) { return source.write(message, promise); }
    @Override public Channel flush() { source.flush(); return this; }
    @Override public ChannelFuture writeAndFlush(Object message, ChannelPromise promise) { return source.writeAndFlush(message, promise); }
    @Override public ChannelFuture writeAndFlush(Object message) { return source.writeAndFlush(message); }
    @Override public ChannelPromise newPromise() { return source.newPromise(); }
    @Override public ChannelProgressivePromise newProgressivePromise() { return source.newProgressivePromise(); }
    @Override public ChannelFuture newSucceededFuture() { return source.newSucceededFuture(); }
    @Override public ChannelFuture newFailedFuture(Throwable cause) { return source.newFailedFuture(cause); }
    @Override public ChannelPromise voidPromise() { return source.voidPromise(); }
    @Override public <T> Attribute<T> attr(AttributeKey<T> key) { return source.attr(key); }
    @Override public <T> boolean hasAttr(AttributeKey<T> key) { return source.hasAttr(key); }
    @Override public int compareTo(Channel other) { return source.compareTo(other); }
    @Override public int hashCode() { return source.hashCode(); }
    @Override public boolean equals(Object other) { return this == other || source.equals(other); }
    @Override public String toString() { return source.toString(); }
  }
}
