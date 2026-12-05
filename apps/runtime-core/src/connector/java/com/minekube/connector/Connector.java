package com.minekube.connector;

import com.minekube.connector.PlayerChannels.SessionChannel;
import io.netty.bootstrap.Bootstrap;
import io.netty.buffer.ByteBuf;
import io.netty.buffer.ByteBufAllocator;
import io.netty.channel.Channel;
import io.netty.channel.ChannelHandlerContext;
import io.netty.channel.ChannelInboundHandlerAdapter;
import io.netty.channel.EventLoopGroup;
import java.lang.foreign.MemorySegment;
import java.lang.foreign.ValueLayout;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.SocketAddress;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.logging.Level;
import java.util.logging.Logger;

/**
 * The connector in this process: the Rust library from {@code packages/connector}, started from the
 * plugin's {@code connector.json}. Each player stream it takes becomes a local Netty connection to
 * {@code target}, the platform's {@link PlayerChannels.ServerChannel}, so the platform sees an ordinary
 * connection with the player's address. Mechanism only: what the connector does is in its config.
 */
public final class Connector implements AutoCloseable {
  /** Set while a connector runs; the native callbacks go here. One per process. */
  private static volatile Connector current;
  private static volatile Logger logger = Logger.getLogger("MinekubeConnector");

  private final Native lib;
  private volatile MemorySegment handle = MemorySegment.NULL;
  private final SocketAddress target;
  private final EventLoopGroup group;
  private final Map<Long, Session> sessions = new ConcurrentHashMap<>();

  private Connector(Native lib, SocketAddress target, EventLoopGroup group) {
    this.lib = lib;
    this.group = group;
    this.target = target;
  }

  /**
   * Starts the connector with {@code config} (the contents of {@code connector.json}), keeping its key
   * and native library in {@code directory}, and connecting every player stream to {@code target} with a
   * local channel on {@code group}, which the caller owns.
   */
  public static synchronized Connector start(Path directory, String config, SocketAddress target, EventLoopGroup group, Logger log) throws Exception {
    if (current != null) throw new IllegalStateException("A connector already runs in this process");
    logger = log;
    Native lib = Native.load(directory);
    Connector connector = new Connector(lib, target, group);
    current = connector;
    try {
      connector.handle = lib.start(config, directory);
      return connector;
    } catch (RuntimeException failure) {
      current = null;
      throw failure;
    }
  }

  /** The instance id, the connector's public key. */
  public String id() {
    return lib.id(handle);
  }

  /** The loopback port of each server name the config gives a selector. */
  public Map<String, Integer> servers() {
    Map<String, Integer> servers = new LinkedHashMap<>();
    for (String line : lib.servers(handle).split("\n")) {
      if (line.isBlank()) continue;
      int space = line.lastIndexOf(' ');
      servers.put(line.substring(0, space), Integer.parseInt(line.substring(space + 1)));
    }
    return servers;
  }

  public int sessions() {
    return sessions.size();
  }

  @Override
  public synchronized void close() {
    if (current != this) return;
    lib.stop(handle);
    current = null;
    for (Session session : List.copyOf(sessions.values())) session.close();
  }

  /** One player stream and the local channel it is bridged to. */
  private final class Session {
    final long id;
    private Channel channel;
    private List<ByteBuf> pending = new ArrayList<>();
    private boolean closed;

    Session(long id) {
      this.id = id;
    }

    /** Bytes from the player; held until the local connection is up. */
    void data(ByteBuf bytes) {
      Channel open;
      synchronized (this) {
        if (closed) {
          bytes.release();
          return;
        }
        if (channel == null) {
          pending.add(bytes);
          return;
        }
        open = channel;
      }
      open.writeAndFlush(bytes, open.voidPromise());
    }

    /** On the channel's event loop, once connected: sends what arrived meanwhile. */
    void connected(Channel connected) {
      synchronized (this) {
        if (closed) {
          connected.close();
          return;
        }
        for (ByteBuf bytes : pending) connected.write(bytes, connected.voidPromise());
        pending = null;
        channel = connected;
      }
      connected.flush();
    }

    /** The player side ended (or the connector stopped). */
    void close() {
      Channel open;
      synchronized (this) {
        if (closed) return;
        closed = true;
        open = channel;
        if (pending != null) {
          pending.forEach(ByteBuf::release);
          pending = null;
        }
      }
      if (open != null) open.close();
    }

    void writable() {
      Channel open;
      synchronized (this) {
        open = channel;
      }
      if (open != null) {
        open.eventLoop().execute(() -> {
          open.config().setAutoRead(true);
          open.read();
        });
      }
    }
  }

  /** Bytes the platform sends go to the player; the platform closing ends the session. */
  private final class Bridge extends ChannelInboundHandlerAdapter {
    private final Session session;

    Bridge(Session session) {
      this.session = session;
    }

    @Override
    public void channelRead(ChannelHandlerContext ctx, Object message) {
      ByteBuf bytes = (ByteBuf) message;
      try {
        int written = (int) lib.write.invokeExact(handle, session.id, MemorySegment.ofBuffer(bytes.nioBuffer()), (long) bytes.readableBytes());
        if (written == 0) ctx.channel().config().setAutoRead(false);
      } catch (Throwable failure) {
        logger.log(Level.WARNING, "Passing bytes to the connector failed", failure);
        ctx.close();
      } finally {
        bytes.release();
      }
    }

    @Override
    public void channelWritabilityChanged(ChannelHandlerContext ctx) throws Exception {
      try {
        if (ctx.channel().isWritable()) {
          lib.resume.invokeExact(handle, session.id);
        } else {
          lib.pause.invokeExact(handle, session.id);
        }
      } catch (Throwable failure) {
        logger.log(Level.WARNING, "Backpressure toward the connector failed", failure);
      }
      super.channelWritabilityChanged(ctx);
    }

    @Override
    public void channelInactive(ChannelHandlerContext ctx) throws Exception {
      if (sessions.remove(session.id) != null) {
        closeNative(session.id);
      }
      super.channelInactive(ctx);
    }

    @Override
    public void exceptionCaught(ChannelHandlerContext ctx, Throwable cause) {
      logger.log(Level.FINE, "Connector session " + session.id + " failed", cause);
      ctx.close();
    }
  }

  private void closeNative(long id) {
    try {
      lib.close.invokeExact(handle, id);
    } catch (Throwable failure) {
      logger.log(Level.WARNING, "Closing a connector session failed", failure);
    }
  }

  private void open(long id, InetSocketAddress client) {
    Session session = new Session(id);
    sessions.put(id, session);
    new Bootstrap()
        .group(group)
        .channelFactory(() -> new SessionChannel(client))
        .handler(new Bridge(session))
        .connect(target)
        .addListener(future -> {
          Channel channel = ((io.netty.channel.ChannelFuture) future).channel();
          if (future.isSuccess()) {
            session.connected(channel);
          } else {
            logger.warning("Connecting a player to the server failed: " + future.cause());
            session.close();
            if (sessions.remove(id) != null) closeNative(id);
          }
        });
  }

  // Native callbacks, on the connector's threads. They must never throw: an exception here ends the JVM.

  static void onSession(long id, MemorySegment ip, long ipLen, short port, MemorySegment host, long hostLen) {
    try {
      Connector connector = current;
      if (connector == null) return;
      byte[] address = ip.reinterpret(ipLen).toArray(ValueLayout.JAVA_BYTE);
      InetAddress inet = address.length == 0 ? InetAddress.getByAddress(new byte[4]) : InetAddress.getByAddress(address);
      connector.open(id, new InetSocketAddress(inet, Short.toUnsignedInt(port)));
    } catch (UnknownHostException | RuntimeException failure) {
      logger.log(Level.WARNING, "Taking a connector session failed", failure);
    }
  }

  static void onData(long id, MemorySegment bytes, long len) {
    try {
      Connector connector = current;
      Session session = connector == null ? null : connector.sessions.get(id);
      if (session == null) return;
      ByteBuf buffer = ByteBufAllocator.DEFAULT.buffer((int) len);
      buffer.writeBytes(bytes.reinterpret(len).asByteBuffer());
      session.data(buffer);
    } catch (RuntimeException failure) {
      logger.log(Level.WARNING, "Passing player bytes failed", failure);
    }
  }

  static void onWritable(long id) {
    try {
      Connector connector = current;
      Session session = connector == null ? null : connector.sessions.get(id);
      if (session != null) session.writable();
    } catch (RuntimeException failure) {
      logger.log(Level.WARNING, "Resuming a connector session failed", failure);
    }
  }

  static void onClosed(long id, MemorySegment reason, long len) {
    try {
      Connector connector = current;
      Session session = connector == null ? null : connector.sessions.remove(id);
      if (session != null) session.close();
    } catch (RuntimeException failure) {
      logger.log(Level.WARNING, "Closing a connector session failed", failure);
    }
  }

  static void onLog(int level, MemorySegment message, long len) {
    try {
      String text = new String(message.reinterpret(len).toArray(ValueLayout.JAVA_BYTE), StandardCharsets.UTF_8);
      logger.log(switch (level) {
        case 1 -> Level.SEVERE;
        case 2 -> Level.WARNING;
        case 3 -> Level.INFO;
        default -> Level.FINE;
      }, "[connector] " + text);
    } catch (RuntimeException ignored) {
      // Nothing to report it to.
    }
  }
}
