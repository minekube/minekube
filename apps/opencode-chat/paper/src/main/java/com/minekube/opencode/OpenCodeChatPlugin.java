package com.minekube.opencode;

import io.papermc.paper.event.player.AsyncChatEvent;
import net.kyori.adventure.text.Component;
import net.kyori.adventure.text.format.NamedTextColor;
import net.kyori.adventure.text.serializer.plain.PlainTextComponentSerializer;
import org.bukkit.command.Command;
import org.bukkit.command.CommandSender;
import org.bukkit.entity.Player;
import org.bukkit.event.EventHandler;
import org.bukkit.event.EventPriority;
import org.bukkit.event.Listener;
import org.bukkit.event.player.PlayerQuitEvent;
import org.bukkit.plugin.java.JavaPlugin;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.Collections;
import java.util.IdentityHashMap;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;

public final class OpenCodeChatPlugin extends JavaPlugin implements Listener {
    // Key by this exact login. Grants and late replies never carry over to a reconnect.
    private final Map<Player, Conversation> players = Collections.synchronizedMap(new IdentityHashMap<>());
    private HttpClient client;
    private String token;
    private URI bridge;

    private static final class Conversation {
        private final UUID id = UUID.randomUUID();
        private CompletableFuture<HttpResponse<String>> pending;
    }

    @Override
    public void onEnable() {
        token = System.getenv("MINEKUBE_OPENCODE_CHAT_TOKEN");
        if (token == null || !token.matches("[\\x21-\\x7e]{32,}")) {
            getLogger().warning("Set MINEKUBE_OPENCODE_CHAT_TOKEN to enable private chat.");
            getServer().getPluginManager().disablePlugin(this);
            return;
        }
        String port = System.getenv().getOrDefault("MINEKUBE_OPENCODE_CHAT_PORT", "8799");
        bridge = URI.create("http://127.0.0.1:" + Integer.parseInt(port));
        client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(2)).build();
        getServer().getPluginManager().registerEvents(this, this);
    }

    @Override
    public void onDisable() {
        if (client == null) return;
        players.values().forEach(this::stop);
        players.clear();
        client.shutdown();
    }

    @Override
    public boolean onCommand(CommandSender sender, Command command, String label, String[] args) {
        if (sender == getServer().getConsoleSender()) {
            if (args.length != 2 || !args[0].equalsIgnoreCase("allow")) {
                sender.sendMessage("Usage: opencode allow <online player>");
                return true;
            }
            Player player = getServer().getPlayerExact(args[1]);
            if (player == null) {
                sender.sendMessage("Player must be online.");
                return true;
            }
            synchronized (players) {
                if (!players.containsKey(player)) players.put(player, null);
            }
            tell(player, "Use /opencode to open your private chat.");
            sender.sendMessage("OpenCode chat allowed for this login: " + player.getName());
            return true;
        }
        if (!(sender instanceof Player player) || !players.containsKey(player)) {
            sender.sendMessage("OpenCode chat requires a grant from the server console for this login.");
            return true;
        }
        if (args.length == 1 && args[0].equalsIgnoreCase("leave")) {
            stop(players.put(player, null));
            tell(player, "Private chat closed. Your messages now go to normal Minecraft chat.");
            return true;
        }
        if (args.length != 0) return false;
        if (players.get(player) == null) players.put(player, new Conversation());
        tell(player, "Private chat is on. Type in chat to talk to OpenCode, or use /opencode leave.");
        return true;
    }

    @EventHandler(priority = EventPriority.HIGHEST)
    public void onChat(AsyncChatEvent event) {
        Player player = event.getPlayer();
        Conversation conversation = players.get(player);
        if (conversation == null) return;
        event.setCancelled(true);
        // A captured message stays private even if /leave runs before send().
        String text = PlainTextComponentSerializer.plainText().serialize(event.originalMessage());
        getServer().getScheduler().runTask(this, () -> send(player, conversation, text));
    }

    @EventHandler
    public void onQuit(PlayerQuitEvent event) {
        stop(players.remove(event.getPlayer()));
    }

    private void send(Player player, Conversation conversation, String text) {
        if (players.get(player) != conversation || !player.isConnected() || text.isBlank()) return;
        if (conversation.pending != null) {
            tell(player, "OpenCode is still replying. This message was not sent.");
            return;
        }
        player.sendMessage(Component.text("You: ", NamedTextColor.GRAY).append(Component.text(text)));
        tell(player, "Thinking…");
        var request = request(conversation).timeout(Duration.ofSeconds(60))
            .header("Content-Type", "text/plain; charset=utf-8")
            .POST(HttpRequest.BodyPublishers.ofString(text))
            .build();
        conversation.pending = client.sendAsync(request, HttpResponse.BodyHandlers.ofString());
        conversation.pending.whenComplete((response, error) -> {
            if (!isEnabled()) return;
            getServer().getScheduler().runTask(this, () -> {
                if (players.get(player) != conversation || !player.isConnected()) return;
                conversation.pending = null;
                tell(player, error == null ? response.body() : "Chat bridge is unavailable. Try again or use /opencode leave.");
            });
        });
    }

    private HttpRequest.Builder request(Conversation conversation) {
        return HttpRequest.newBuilder(bridge.resolve("/chat/" + conversation.id))
            .header("Authorization", "Bearer " + token);
    }

    private void stop(Conversation conversation) {
        if (conversation == null || conversation.pending == null) return;
        conversation.pending.cancel(true);
        client.sendAsync(request(conversation).timeout(Duration.ofSeconds(3)).DELETE().build(),
            HttpResponse.BodyHandlers.discarding());
    }

    private static void tell(Player player, String text) {
        player.sendMessage(Component.text("OpenCode: ", NamedTextColor.AQUA).append(Component.text(text)));
    }
}
