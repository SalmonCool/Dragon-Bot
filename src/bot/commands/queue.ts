import { MessageFlags, SlashCommandBuilder } from 'discord.js';
import type { QueueEntry } from '../../audio/queue.js';
import { session } from '../../audio/session.js';
import type { Command } from '../command.js';

const MAX_SHOWN = 15;

/** Positions shown to users are 1-based; the queue array is not. */
function entryAt(position: number): QueueEntry | undefined {
  return session.queued[position - 1];
}

function formatDuration(seconds: number | undefined): string {
  if (!seconds) return '';
  const minutes = Math.floor(seconds / 60);
  const rest = Math.floor(seconds % 60);
  return ` \`${minutes}:${String(rest).padStart(2, '0')}\``;
}

/** Shows why an entry is not simply waiting its turn. */
function statusNote(entry: QueueEntry): string {
  switch (entry.state) {
    case 'resolving':
      return entry.progress !== undefined
        ? ` *(loading ${Math.round(entry.progress * 100)}%)*`
        : ' *(loading)*';
    case 'failed':
      return ` ⚠ *${entry.error ?? 'failed'}*`;
    default:
      return '';
  }
}

function describe(entry: QueueEntry): string {
  const artist = entry.artist ? ` — ${entry.artist}` : '';
  const loop = entry.loop ? ' *(loop)*' : '';
  return `${entry.title}${artist}${formatDuration(entry.durationSeconds)}${loop}${statusNote(entry)}`;
}

export const queue: Command = {
  data: new SlashCommandBuilder()
    .setName('queue')
    .setDescription('Show and manage the music queue.')
    .addSubcommand((sub) => sub.setName('show').setDescription('Show what is queued.'))
    .addSubcommand((sub) =>
      sub
        .setName('remove')
        .setDescription('Remove one track from the queue.')
        .addIntegerOption((option) =>
          option
            .setName('position')
            .setDescription('Queue position, as shown by /queue show')
            .setRequired(true)
            .setMinValue(1),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('jump')
        .setDescription('Skip straight to a queued track.')
        .addIntegerOption((option) =>
          option
            .setName('position')
            .setDescription('Queue position to jump to')
            .setRequired(true)
            .setMinValue(1),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('move')
        .setDescription('Move a track to a different position.')
        .addIntegerOption((option) =>
          option.setName('from').setDescription('Current position').setRequired(true).setMinValue(1),
        )
        .addIntegerOption((option) =>
          option.setName('to').setDescription('New position').setRequired(true).setMinValue(1),
        ),
    )
    .addSubcommand((sub) =>
      sub.setName('shuffle').setDescription('Shuffle the pending queue.'),
    )
    .addSubcommand((sub) =>
      sub
        .setName('clear')
        .setDescription('Empty the queue but keep the current track playing.'),
    )
    .addSubcommand((sub) =>
      sub
        .setName('repeat')
        .setDescription('Start the queue over when it ends.')
        .addBooleanOption((option) =>
          option.setName('enabled').setDescription('On or off').setRequired(true),
        ),
    ),

  async execute(interaction) {
    const sub = interaction.options.getSubcommand();

    switch (sub) {
      case 'remove': {
        const position = interaction.options.getInteger('position', true);
        const target = entryAt(position);
        if (!target) {
          await interaction.reply({
            content: `Nothing at position ${position}.`,
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        session.removeFromQueue(target.id);
        await interaction.reply(`Removed **${target.title}** from the queue.`);
        return;
      }

      case 'jump': {
        const position = interaction.options.getInteger('position', true);
        const target = entryAt(position);
        if (!target) {
          await interaction.reply({
            content: `Nothing at position ${position}.`,
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        session.playNow(target.id);
        await interaction.reply(`Jumping to **${target.title}**.`);
        return;
      }

      case 'move': {
        const from = interaction.options.getInteger('from', true);
        const to = interaction.options.getInteger('to', true);
        const target = entryAt(from);
        if (!target) {
          await interaction.reply({
            content: `Nothing at position ${from}.`,
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        session.moveInQueue(target.id, to - 1);
        await interaction.reply(`Moved **${target.title}** to position ${to}.`);
        return;
      }

      case 'shuffle': {
        const count = session.shuffleQueue();
        await interaction.reply(
          count > 1 ? `Shuffled ${count} tracks.` : 'Not enough queued to shuffle.',
        );
        return;
      }

      case 'clear': {
        const removed = session.clearQueue();
        await interaction.reply(
          removed > 0
            ? `Cleared ${removed} queued track(s). Current track still playing.`
            : 'The queue was already empty.',
        );
        return;
      }

      case 'repeat': {
        const enabled = interaction.options.getBoolean('enabled', true);
        session.setRepeat(enabled);
        await interaction.reply(
          enabled
            ? 'Repeat on — the queue will start over when it ends.'
            : 'Repeat off.',
        );
        return;
      }

      default: {
        const current = session.nowPlayingTrack;
        const upcoming = session.queued;

        if (!current && upcoming.length === 0) {
          await interaction.reply({
            content: 'The music queue is empty.',
            flags: MessageFlags.Ephemeral,
          });
          return;
        }

        const lines: string[] = [];

        if (current) {
          const paused = session.musicPaused ? ' *(paused)*' : '';
          lines.push(`**Now playing:** ${describe(current)}${paused}`);
        }

        if (upcoming.length > 0) {
          lines.push('', '**Up next:**');
          lines.push(
            ...upcoming
              .slice(0, MAX_SHOWN)
              .map((entry, index) => `\`${index + 1}.\` ${describe(entry)}`),
          );

          if (upcoming.length > MAX_SHOWN) {
            lines.push(`*...and ${upcoming.length - MAX_SHOWN} more*`);
          }
        }

        if (session.repeat) lines.push('', '*Repeat is on.*');

        await interaction.reply(lines.join('\n'));
      }
    }
  },
};
