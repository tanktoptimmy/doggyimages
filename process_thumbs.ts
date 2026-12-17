const sharp = require('sharp');
const fs = require('fs/promises'); // Use fs/promises for async/await
const path = require('path');

const inputFolder = path.join(__dirname, 'thumbs/input_images');
const outputFolder = path.join(__dirname, 'thumbs/output_images');

const processImages = async () => {
  try {
    // Create the output folder if it doesn't exist
    await fs.mkdir(outputFolder, { recursive: true });

    // Read all files from the input folder
    const files = await fs.readdir(inputFolder);

    // Filter for .webp files
    const webpFiles = files.filter(file => path.extname(file).toLowerCase() === '.webp');

    if (webpFiles.length === 0) {
      console.log('No .webp images found in the input folder.');
      return;
    }

    // Process each .webp file
    for (const file of webpFiles) {
      const inputPath = path.join(inputFolder, file);
      const outputPath = path.join(outputFolder, file);

      try {
        await sharp(inputPath)
          .resize(600, 600, {
            fit: sharp.fit.cover,
            position: sharp.strategy.attention
          })
          .webp({ quality: 90 })
          .toFile(outputPath);

        console.log(`Successfully processed ${file}. Output saved to ${outputPath}`);
      } catch (err) {
        console.error(`Failed to process ${file}:`, err);
      }
    }
  } catch (err) {
    console.error('Error during image processing:', err);
  }
};

processImages();