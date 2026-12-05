package com.minekube.network.runtime.connector;

import com.minekube.connector.Connector;
import com.minekube.connector.PlayerChannels;
import com.velocitypowered.api.proxy.ProxyServer;
import com.velocitypowered.api.proxy.server.ServerInfo;
import io.netty.bootstrap.ServerBootstrap;
import io.netty.channel.Channel;
import io.netty.channel.ChannelInitializer;
import io.netty.channel.ChannelOption;
import io.netty.channel.EventLoopGroup;
import io.netty.channel.IoEventLoop;
import io.netty.channel.IoEventLoopGroup;
import io.netty.channel.IoHandlerFactory;
import io.netty.channel.MultiThreadIoEventLoopGroup;
import io.netty.channel.SingleThreadIoEventLoop;
import io.netty.channel.WriteBufferWaterMark;
import io.netty.channel.local.LocalAddress;
import io.netty.channel.local.LocalIoHandler;
import io.netty.channel.nio.NioIoHandler;
import io.netty.util.concurrent.DefaultThreadFactory;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.net.InetSocketAddress;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Map;
import java.util.concurrent.Executor;
import java.util.concurrent.ThreadFactory;
import java.util.function.Supplier;
import java.util.logging.Logger;

/**
 * Makes Velocity reachable through the connector, and its backends reachable by selector. Players get a
 * local channel set up by Velocity's current frontend initializer, on event loops that also take
 * Velocity's sockets, so its backend connections work as usual. Every server name the connector config
 * gives a selector is registered (again) at the connector's loopback port for it. From Connect's
 * {@code VelocityInjector}, without its add-ons.
 */
public final class VelocityConnector implements AutoCloseable {
  private final EventLoopGroup boss;
  private final EventLoopGroup workers;
  private final EventLoopGroup sessions = new MultiThreadIoEventLoopGroup(2, new DefaultThreadFactory("Minekube Connector Session", true), LocalIoHandler.newFactory());
  private final Channel serverChannel;
  private final Connector connector;

  public VelocityConnector(ProxyServer proxy, Path directory, Path config) throws Exception {
    Logger logger = Logger.getLogger("MinekubeConnector");
    Object connections = field(proxy, "cm");
    Supplier<?> initializers = (Supplier<?>) field(connections, "serverChannelInitializer");
    WriteBufferWaterMark writeMark = (WriteBufferWaterMark) field(null, connections.getClass(), "SERVER_WRITE_MARK");
    IoEventLoopGroup velocityWorkers = (IoEventLoopGroup) field(connections, "workerGroup");
    IoHandlerFactory localFactory = LocalIoHandler.newFactory();
    IoHandlerFactory socketFactory = socketHandlerFactory();
    IoHandlerFactory both = executor -> new IoHandlerWrapper(localFactory.newHandler(executor), socketFactory.newHandler(executor));
    boss = new MultiThreadIoEventLoopGroup(1, new DefaultThreadFactory("Minekube Connector Boss", true), localFactory);
    workers = new MultiThreadIoEventLoopGroup(0, (ThreadFactory) new DefaultThreadFactory("Minekube Connector Worker", true), both) {
      @Override
      protected IoEventLoop newChild(Executor executor, IoHandlerFactory factory, Object... args) {
        return new SingleThreadIoEventLoop(velocityWorkers, executor, both);
      }
    };
    Method initChannel = ChannelInitializer.class.getDeclaredMethod("initChannel", Channel.class);
    initChannel.setAccessible(true);
    serverChannel = new ServerBootstrap()
        .channel(PlayerChannels.ServerChannel.class)
        // Velocity's current initializer for each connection: plugins may wrap it after this starts.
        .childHandler(new ChannelInitializer<>() {
          @Override
          protected void initChannel(Channel channel) throws Exception {
            initChannel.invoke(initializers.get(), channel);
          }
        })
        .group(boss, workers)
        .childOption(ChannelOption.WRITE_BUFFER_WATER_MARK, writeMark)
        .localAddress(LocalAddress.ANY)
        .bind()
        .syncUninterruptibly()
        .channel();
    try {
      connector = Connector.start(directory, Files.readString(config), serverChannel.localAddress(), sessions, logger);
    } catch (Exception failure) {
      close(false);
      throw failure;
    }
    for (Map.Entry<String, Integer> server : connector.servers().entrySet()) {
      proxy.getServer(server.getKey()).ifPresent(registered -> proxy.unregisterServer(registered.getServerInfo()));
      proxy.registerServer(new ServerInfo(server.getKey(), new InetSocketAddress("127.0.0.1", server.getValue())));
      logger.info("Server " + server.getKey() + " goes through the connector (127.0.0.1:" + server.getValue() + ")");
    }
    logger.info("Connector started: instance " + connector.id());
  }

  /** The I/O handler of Velocity's transport (epoll, kqueue, io_uring or NIO). */
  @SuppressWarnings("unchecked")
  private static IoHandlerFactory socketHandlerFactory() {
    try {
      Class<?> transport = Class.forName("com.velocitypowered.proxy.network.TransportType");
      Object best = transport.getMethod("bestType").invoke(null);
      return ((Supplier<IoHandlerFactory>) field(best, transport, "ioHandlerFactorySupplier")).get();
    } catch (ReflectiveOperationException | LinkageError unknown) {
      return NioIoHandler.newFactory();
    }
  }

  private static Object field(Object owner, String name) throws ReflectiveOperationException {
    return field(owner, owner.getClass(), name);
  }

  private static Object field(Object owner, Class<?> type, String name) throws ReflectiveOperationException {
    Field field = type.getDeclaredField(name);
    field.setAccessible(true);
    return field.get(owner);
  }

  private void close(boolean started) {
    if (started) connector.close();
    serverChannel.close().syncUninterruptibly();
    boss.shutdownGracefully();
    workers.shutdownGracefully();
    sessions.shutdownGracefully();
  }

  @Override
  public void close() {
    close(true);
  }
}
