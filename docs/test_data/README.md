# PDF, image, audio, and video test fixtures

## PDF

Both PDFs were generated locally from synthetic data for testing the Yandex PDF parser. The local integration checks used real Poppler and stubbed Vision OCR responses.

| File | Contents | Expected behavior |
| --- | --- | --- |
| [pdf-mixed.pdf](pdf-mixed.pdf) | Three pages. A text table with `Sample package` and quantity `120`, a page with only a rectangle, and a text appendix. | Read pages 1 and 3 locally. Send only page 2 to OCR. With live OCR, page 2 has no text to recognize. Verify that the table and appendix appear in order. |
| [pdf-large-image-only.pdf](pdf-large-image-only.pdf) | Two image-only pages containing plain rectangles. The file is about 12 MB and each page fits the 10 MB OCR limit. | Send two single-page OCR requests. With live OCR, the parse should report that the PDF has no readable text. This fixture checks splitting by size. |

## Image

[card-ru.png](card-ru.png) is a copy of the synthetic business card used by the chat eval. The parsed text should include «ООО Ромашка-Тест» and «Пётр Сергеевич Петров». [Expected card contents](../../src/server/chat/eval/fixtures/cards.json)

## Audio

[meeting-vector.wav](meeting-vector.wav) is a synthetic voice note from the chat eval. The recording mentions company «Вектор», 200 items, a budget of two million rubles, and a Friday deadline. Expect one speaker, timestamps, and a Russian summary. [Source text](../../src/server/chat/eval/fixtures/voice/meeting-vector.txt)

## Video

- [meeting-vector.mp4](meeting-vector.mp4) shows three title cards (`VECTOR TEST`, `200 ITEMS`, `PROPOSAL BY FRIDAY`) and uses the synthetic WAV above with a delayed audio start. Expect visual Markdown and a linked audio transcript with timestamps on the video timeline.
- [meeting-vector-silent.mp4](meeting-vector-silent.mp4) uses the same visual track. Expect visual Markdown and a linked audio block with «В видео нет речи» (No speech in the video).
