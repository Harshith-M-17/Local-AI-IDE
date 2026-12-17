import { readProjectFile } from "./files.js";

export async function verifyFile(
  filePath: string,
  expectedText: string,
  unexpectedText?: string
): Promise<string> {
  if (!expectedText) {
    throw new Error(
      "expectedText is required."
    );
  }

  const content =
    await readProjectFile(filePath);

  const expectedExists =
    content.includes(expectedText);

  if (!expectedExists) {
    return (
      `VERIFICATION FAILED: ${filePath}\n` +
      `Expected text was not found in the file.`
    );
  }

  if (
    unexpectedText &&
    content.includes(unexpectedText)
  ) {
    return (
      `VERIFICATION FAILED: ${filePath}\n` +
      `Expected text was found, but unexpected old text is still present.`
    );
  }

  return (
    `VERIFICATION PASSED: ${filePath}\n` +
    `Expected text was found successfully.`
  );
}

