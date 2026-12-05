package com.minekube.games.runtime.connector;

import com.minekube.connector.Connector;
import com.minekube.connector.PlayerChannels;
import io.netty.bootstrap.ServerBootstrap;
import io.netty.channel.Channel;
import io.netty.channel.ChannelFuture;
import io.netty.channel.ChannelHandler;
import io.netty.channel.ChannelInitializer;
import io.netty.channel.DefaultEventLoopGroup;
import io.netty.channel.EventLoopGroup;
import io.netty.channel.local.LocalAddress;
import io.netty.util.concurrent.DefaultThreadFactory;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.lang.reflect.ParameterizedType;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import org.bukkit.plugin.Plugin;

/**
 * Makes this Paper server reachable through the connector: a local server channel that runs the server's
 * own channel initializer (so ViaVersion and anything else hooked into it applies), and the connector
 * bridging each player stream to it. Compiled to Java 22, the first with FFM; the plugin loads it only
 * there.
 */
public final class PaperConnector implements AutoCloseable {
  private final EventLoopGroup group = new DefaultEventLoopGroup(0, new DefaultThreadFactory("Minekube Connector Paper", true));
  private final Channel serverChannel;
  private final Connector connector;

  public PaperConnector(Plugin plugin, Path config) throws Exception {
    ChannelInitializer<Channel> initializer = serverInitializer();
    Method initChannel = ChannelInitializer.class.getDeclaredMethod("initChannel", Channel.class);
    initChannel.setAccessible(true);
    ChannelFuture bound = new ServerBootstrap()
        .channel(PlayerChannels.ServerChannel.class)
        .childHandler(new ChannelInitializer<>() {
          @Override
          protected void initChannel(Channel channel) throws Exception {
            initChannel.invoke(initializer, channel);
          }
        })
        .group(group)
        .localAddress(LocalAddress.ANY)
        .bind()
        .syncUninterruptibly();
    serverChannel = bound.channel();
    try {
      connector = Connector.start(plugin.getDataFolder().toPath(), Files.readString(config), serverChannel.localAddress(), group, plugin.getLogger());
    } catch (Exception failure) {
      serverChannel.close();
      group.shutdownGracefully();
      throw failure;
    }
    plugin.getLogger().info("Connector started: instance " + connector.id());
  }

  /** The initializer Paper gives every connection, found on its listening channel. */
  @SuppressWarnings("unchecked")
  private static ChannelInitializer<Channel> serverInitializer() throws Exception {
    Class<?> minecraftServer = Class.forName("net.minecraft.server.MinecraftServer");
    Object server = minecraftServer.getMethod("getServer").invoke(null);
    Object listener = null;
    for (Method method : minecraftServer.getMethods()) {
      if (method.getParameterCount() == 0 && method.getReturnType().getSimpleName().equals("ServerConnectionListener")) {
        listener = method.invoke(server);
      }
    }
    if (listener == null) throw new IllegalStateException("Paper's connection listener was not found");
    for (Field field : listener.getClass().getDeclaredFields()) {
      if (field.getType() != List.class || !(field.getGenericType() instanceof ParameterizedType type)
          || type.getActualTypeArguments()[0] != ChannelFuture.class) continue;
      field.setAccessible(true);
      for (ChannelFuture future : List.copyOf((List<ChannelFuture>) field.get(listener))) {
        for (String name : future.channel().pipeline().names()) {
          ChannelHandler handler = future.channel().pipeline().get(name);
          if (handler == null) continue;
          try {
            Field child = handler.getClass().getDeclaredField("childHandler");
            child.setAccessible(true);
            return (ChannelInitializer<Channel>) child.get(handler);
          } catch (NoSuchFieldException notTheAcceptor) {
            // Another handler on the listening channel.
          }
        }
      }
    }
    throw new IllegalStateException("Paper is not listening yet");
  }

  @Override
  public void close() {
    connector.close();
    serverChannel.close().syncUninterruptibly();
    group.shutdownGracefully();
  }
}
