export const tools = [
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read the contents of a file in the project.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Path of the file to read.",
          },
        },
        required: ["path"],
      },
    },
  },
];