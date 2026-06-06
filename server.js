require("dotenv").config();
const express = require("express");
const multer = require("multer");
const pdfParse = require("pdf-parse");
const fs = require("fs");
const path = require("path");
const OpenAI = require("openai");
const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
});

const app = express();
app.use(express.json());
app.use(express.static(__dirname));

const upload = multer({ dest: "uploads/" });

app.post("/upload-pdf", upload.single("pdf"), async (req, res) => {
  const dataBuffer = fs.readFileSync(req.file.path);
  const pdfData = await pdfParse(dataBuffer);
  fs.unlinkSync(req.file.path);
  res.json({ text: pdfData.text });
});

app.post("/generate-quiz", async (req, res) => {
  const { text, difficulty, questionType } = req.body;
  if (!text) return res.status(400).json({ message: "No text provided" });
  // split into paragraphs rather than naive sentences to avoid breaking LaTeX formulas
  const sentences = text
    .split(/\n+/)               // separate on one or more newlines
    .map(s => s.trim())
    .filter((s) => s.length > 30)
    .map(s => s.replace(/[&\/\\]/g, ' '));  // remove ampersands, slashes, backslashes
  let quiz = [];
  let answerKey = [];
  const difficultyOptions = ["easy", "medium", "hard"];
  const difficultyInput = (difficulty || "Mixed").toString();
  const diffLower = difficultyInput.toLowerCase();
  const qTypeInput = (questionType || "Theory").toString();
  const qTypeLower = qTypeInput.toLowerCase();
  if (sentences.length === 0) return res.status(400).json({ message: "No suitable sentences found in text" });

  // Generate up to 20 questions. If questionType is 'both', produce a numerical and theory question per sentence (until limit reached).
  let idCounter = 1;
  let sentenceIndex = 0;
  while (quiz.length < 20) {
    const sentence = sentences[sentenceIndex % sentences.length].trim();
    sentenceIndex++;
    const desiredDifficulty = diffLower === "mixed" ? difficultyOptions[quiz.length % 3] : diffLower;

    // determine which qTypes to produce for this sentence
    const typesToProduce = qTypeLower === "both" ? ["numerical", "theory"] : [qTypeLower];

    for (const produceType of typesToProduce) {
      if (quiz.length >= 20) break;
      // vary question structure based on index to avoid repetition
      const structureIndex = quiz.length % 5;
      let opener = "";
      if (produceType === "numerical") {
        const numericalOpeners = [
          "Calculate the value of",
          "Determine the result of",
          "Solve for the unknown in",
          "If the following holds, compute",
          "Which of the following equals"
        ];
        opener = numericalOpeners[structureIndex % numericalOpeners.length];
      } else {
        // List of natural, non-repeating openers for theory questions
        const theoryOpeners = [
          "Identify the concept described below.",
          "Which concept does the following statement refer to?",
          "Select the correct term for the given explanation.",
          "Determine the principle illustrated below.",
          "The following description best represents which concept?",
          "Choose the most appropriate answer.",
          "Which law or rule is exemplified here?",
          "What is the underlying idea in the following?",
          "Name the property demonstrated below.",
          "State the concept that fits this description."
        ];
        // Track used openers in this batch to avoid repeats
        if (!global.usedTheoryOpeners) global.usedTheoryOpeners = [];
        // Reset if all used
        if (global.usedTheoryOpeners.length >= theoryOpeners.length) global.usedTheoryOpeners = [];
        // Pick first unused
        opener = theoryOpeners.find(o => !global.usedTheoryOpeners.includes(o)) || theoryOpeners[0];
        global.usedTheoryOpeners.push(opener);
      }

      // prompt tailored to numerical or theory
      let prompt;
      if (produceType === "numerical") {
        prompt = `INSTRUCTION: Create a numerical problem that MUST start with: "${opener}". Based on: "${sentence}". The question must require calculation. Use math notation (√, π, fractions). Create 4 distinct numeric options (A,B,C,D). Only 1 correct. Output valid JSON: {"question":"${opener} [complete the question here]","options":["A","B","C","D"],"answer":"X","explanation":"...","topic":"...","difficulty":"${desiredDifficulty}","qType":"Numerical"}. The "question" field MUST begin with exactly: "${opener}"`;
      } else {
        prompt = `INSTRUCTION: Create a high-quality theory multiple-choice question based on: "${sentence}". Do NOT use a fixed template. Vary the question style naturally using formats such as: Identify the concept described below. Which concept does the following statement refer to? Select the correct term for the given explanation. Determine the principle illustrated below. The following description best represents which concept? Choose the most appropriate answer. Ensure that different questions use different sentence structures. Avoid repeating the same opening phrase across questions. Provide 4 options (A, B, C, D) with only one correct answer. Clearly indicate the correct answer separately. The question MUST start with: "${opener}". Output valid JSON: {"question":"${opener} [complete the question here]","options":["A","B","C","D"],"answer":"X","explanation":"...","topic":"...","difficulty":"${desiredDifficulty}","qType":"Theory"}. The "question" field MUST begin with exactly: "${opener}"`;
      }

      try {
        const aiRes = await openai.chat.completions.create({
          model: "gpt-3.5-turbo",
          messages: [
            { role: "system", content: "You are a math question generator that creates questions starting EXACTLY with the given opener phrase. Follow JSON format precisely." },
            { role: "user", content: prompt },
          ],
          max_tokens: 400,
          temperature: 0.5
        });
        let content = aiRes.choices[0].message.content;
        // DEBUG: log first AI response for inspection
        if (quiz.length < 2) console.error(`DEBUG [Q${quiz.length+1}] Opener: "${opener}"`);
        if (quiz.length < 2) console.error(`DEBUG [Q${quiz.length+1}] AI Response:`, content.substring(0, 300));
        let qObj;
        try {
          qObj = JSON.parse(content);
          if (quiz.length < 2) console.error(`DEBUG [Q${quiz.length+1}] Parsed question:`, qObj.question.substring(0, 100));
        } catch {
          const match = content.match(/\{[\s\S]*\}/);
          if (match) qObj = JSON.parse(match[0]);
          else throw new Error("AI did not return JSON");
        }

        // normalize fields
        qObj.difficulty = (qObj.difficulty || desiredDifficulty).toString().toLowerCase();
        qObj.qType = produceType === "numerical" ? "Numerical" : "Theory";
        // sanitize question to remove problematic characters
        qObj.question = qObj.question ? qObj.question.replace(/[&\/\\]/g, ' ') : qObj.question;
        // ENFORCE opener at start
        if (qObj.question && opener && !qObj.question.trim().toLowerCase().startsWith(opener.toLowerCase())) {
          qObj.question = opener + ' ' + qObj.question.trim();
        }
        qObj.options = Array.isArray(qObj.options) ? [...new Set(qObj.options.map(o=>o.toString().replace(/[&\/\\]/g,' ')))] .slice(0,4) : [];
        // fill options to 4 unique entries if needed
        const fillers = [sentence, "An alternative explanation", "A partially related idea", "An unrelated statement", "A common misconception"];
        let fi = 0;
        while (qObj.options.length < 4 && fi < fillers.length) {
          const fill = fillers[fi++];
          if (!qObj.options.includes(fill)) qObj.options.push(fill);
        }
        let suffix = 1;
        while (qObj.options.length < 4) {
          const candidate = `Option ${suffix++}`;
          if (!qObj.options.includes(candidate)) qObj.options.push(candidate);
        }
        if (!qObj.answer || !qObj.options.includes(qObj.answer)) {
          qObj.answer = qObj.options[0];
        }

        // ensure question text
        qObj.question = qObj.question || (produceType === "numerical" ? `${opener} using: ${sentence}` : `${opener}: ${sentence}`);

        quiz.push({ id: idCounter++, ...qObj, options: qObj.options });
        answerKey.push({ id: idCounter-1, answer: qObj.answer, type: "MCQ", topic: qObj.topic || sentence.split(" ")[0], difficulty: qObj.difficulty, qType: qObj.qType });
      } catch (err) {
        // fallback: create simple MCQ depending on type
        const fallbackOptions = shuffle([sentence, "Opposite concept", "Unrelated statement", "Incomplete explanation"]).slice(0,4);
        const fallbackQuestion = produceType === "numerical" ? `Perform calculation based on: "${sentence}"` : `What is the main concept of: "${sentence}"`;
        quiz.push({ id: idCounter++, topic: sentence.split(" ")[0], difficulty: desiredDifficulty, question: fallbackQuestion, options: fallbackOptions, answer: fallbackOptions[0], explanation: "Fallback generated question.", qType: produceType === "numerical" ? "Numerical" : "Theory" });
        answerKey.push({ id: idCounter-1, answer: fallbackOptions[0], type: "MCQ", topic: sentence.split(" ")[0], difficulty: desiredDifficulty, qType: produceType === "numerical" ? "Numerical" : "Theory" });
      }
    }

    // safety: if we've looped many times and still have no questions, break
    if (sentenceIndex > sentences.length * 10 && quiz.length === 0) break;
  }

  res.json({ quiz, answerKey });
});

// AI hint endpoint using OpenAI
app.post("/ai-hint", async (req, res) => {
  const { question, wrongAnswer, correctAnswer, explanation } = req.body;
  try {
    const aiRes = await openai.chat.completions.create({
      model: "gpt-3.5-turbo",
      messages: [
        {
          role: "system",
          content:
            "You are a helpful tutor. Give a hint to help the user understand their mistake and guide them to the correct answer.",
        },
        {
          role: "user",
          content: `Question: ${question}\nUser's answer: ${wrongAnswer}\nCorrect answer: ${correctAnswer}\nExplanation: ${explanation}\nGive a helpful hint.`,
        },
      ],
      max_tokens: 100,
    });
    const hint = aiRes.choices[0].message.content.trim();
    res.json({ hint });
  } catch (err) {
    let hint = `Think about why "${wrongAnswer}" is not correct. Focus on the key idea: ${correctAnswer.slice(0, 40)}...`;
    if (explanation) {
      hint += `\nHint: ${explanation}`;
    }
    res.json({ hint });
  }
});

function shuffle(arr) {
  return arr.sort(() => Math.random() - 0.5);
}

app.listen(3000, () =>
  console.log("🚀 Server running at http://localhost:3000"),
);
