package com.minekube.games.demo

import io.papermc.paper.command.brigadier.BasicCommand
import io.papermc.paper.command.brigadier.CommandSourceStack
import net.kyori.adventure.text.Component
import org.bukkit.command.CommandSender
import org.bukkit.entity.Player
import java.util.Locale

internal const val PLAYER_MODE = "^(survival|adventure|creative|spectator)$"
internal const val GAME_ADMIN = "minekube.games.admin"
private const val MAX_ARGS = 4
private const val MAX_ARG_LENGTH = 256

internal data class ItemBinding(
    @field:Text(pattern = KEY) val key: String,
    @field:Text val value: String,
)

internal data class MenuOpenGuard(
    @field:Text(pattern = PLAYER_MODE) val mode: String,
    val binding: ItemBinding,
)

@EventTag("command.invoked")
internal data class CommandInvoked(
    @field:Text(max = 16, pattern = PLAYER) val player: String,
    @field:ListLimit(MAX_ARGS) val args: List<String>,
    @field:Text(pattern = PLAYER_MODE) val mode: String,
    @field:ListLimit(9) val bindings: List<ItemBinding>,
    @field:Optional val admin: Boolean?,
) : GameEvent

internal class PaperGameCommand(
    private val available: () -> Boolean,
    private val invoke: (Player, List<String>) -> Boolean,
    private val suggestions: List<List<String>>,
) : BasicCommand {
    override fun permission() = "minekube.games.command"

    override fun canUse(sender: CommandSender) = available() && sender is Player && sender.hasPermission(permission())

    override fun execute(source: CommandSourceStack, args: Array<String>) {
        val sender = source.sender
        when {
            sender !is Player || source.executor != sender -> sender.sendMessage(Component.text("/game is a player command."))
            !canUse(sender) -> sender.sendMessage(Component.text("You do not have permission to use /game."))
            args.size > MAX_ARGS || args.any { it.length > MAX_ARG_LENGTH } ->
                sender.sendMessage(Component.text("Too many or too long game command arguments."))
            !invoke(sender, args.toList()) ->
                sender.sendMessage(Component.text("Game commands are busy. Try again shortly."))
        }
    }

    override fun suggest(source: CommandSourceStack, args: Array<String>): Collection<String> {
        val sender = source.sender
        if (!canUse(sender) || source.executor != sender) return emptyList()

        val entered = args.dropLast(1).filterNot(String::isEmpty).map { it.lowercase(Locale.ROOT) }
        val prefix = args.lastOrNull().orEmpty()
        return suggestions.mapNotNull { route ->
            route.getOrNull(entered.size)?.takeIf {
                entered == route.take(entered.size) && it.startsWith(prefix, ignoreCase = true)
            }
        }.distinct()
    }
}
