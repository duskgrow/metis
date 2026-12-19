import tsParser from "@typescript-eslint/parser";
import reactHooks from "eslint-plugin-react-hooks";

export default [
  {
    files: ["renderer/**/*.{ts,tsx}"],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaFeatures: { jsx: true },
        sourceType: "module",
      },
    },
    plugins: { "react-hooks": reactHooks },
    rules: {
      // Guards against React #310 (conditional hooks / hooks after an early
      // return), which unmounts the renderer tree and leaves a black window.
      "react-hooks/rules-of-hooks": "error",
    },
  },
];
