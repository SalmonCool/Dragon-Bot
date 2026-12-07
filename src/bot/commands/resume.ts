import { MessageFlags, SlashCommandBuilder } from 'discord.js';
import { session } from '../../audio/session.js';
import type { Command } from '../command.js';

export const resume: Command = {
  data: new SlashCommandBuilder()
    .setName('resume')
    .setDescription('Resume paused music.'),

  async execute(interaction) {
    if (!session.setMusicPaused(false)) {
      await interaction.reply({
        content: 'Music is not paused.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await interaction.reply('Music resumed.');
  },
};
