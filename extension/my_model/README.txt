Place your Teachable Machine Image model files here. All three are required:

1. model.json
2. metadata.json
3. weights.bin

Export from Teachable Machine:
  Image Project -> Export -> TensorFlow.js -> Download

Copy all three files from the downloaded zip into this folder (extension/my_model/).
Reload the extension after adding files.

Your model's classes (e.g. Happy, Sad, Confused, Neutral) will be used by MyZen
to send personalized messages when certain emotions are detected.
