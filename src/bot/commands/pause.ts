import { MessageFlags, SlashCommandBuilder } from 'discord.js';
import { session } from '../../audio/session.js';
import type { Command } from '../command.js';

export const pause: Command = {
  data: new SlashCommandBuilder()
    .setName('pause')
    .setDescription('Pause the music. Ambience and effects keep playing.'),

  async execute(interaction) {
    if (!session.nowPlayingTrack) {
      await interaction.reply({
        content: 'No music is playing.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (!session.setMusicPaused(true)) {
      await interaction.reply({
        content: 'Music is already paused.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await interaction.reply('Music paused. `/resume` to continue.');
  },
};
