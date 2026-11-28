// Seed content only. Each question: [text, [4 options], correctIndex, explanation, difficulty].
const q = (questionText, options, correctAnswer, explanation, difficulty) => ({ questionText, options, correctAnswer, explanation, difficulty });

module.exports = [
  {
    name: 'Verilog',
    description: 'Hardware description language fundamentals for digital design.',
    levels: [
      {
        levelNumber: 1,
        name: 'Fundamentals',
        description: 'Basic syntax, data types and operators.',
        questions: [
          q('Which Verilog net type models a physical connection driven by a continuous assignment?', ['reg', 'wire', 'integer', 'real'], 1, 'A wire represents a connection and is driven by continuous assignments or module outputs.', 'easy'),
          q('Which operator performs a bitwise XOR in Verilog?', ['^', '&', '|', '~'], 0, '^ is bitwise XOR; & is AND, | is OR and ~ is NOT.', 'easy'),
          q("How is the literal 4'b1010 interpreted?", ['A 4-bit binary value 1010', 'A 4-digit decimal number 1010', 'A 4-bit hexadecimal value 1010', 'The value 1010 repeated 4 times'], 0, "The format is <size>'<base><value>: 4 bits, binary base, value 1010.", 'easy'),
        ],
      },
      {
        levelNumber: 2,
        name: 'Intermediate',
        description: 'Sequential logic and procedural blocks.',
        questions: [
          q('Which assignment style is generally recommended for modelling flip-flops inside a clocked always block?', ['Blocking (=)', 'Non-blocking (<=)', 'Continuous (assign)', 'force'], 1, 'Non-blocking assignments update registers at the end of the time step, matching real flip-flop behaviour.', 'medium'),
          q('What does always @(posedge clk or negedge rst_n) typically describe?', ['A flip-flop with an asynchronous active-low reset', 'A latch with a synchronous reset', 'Purely combinational logic', 'A clock divider without reset'], 0, 'The block triggers on the clock edge or when the active-low reset falls, which is an asynchronous reset.', 'medium'),
          q('What is a common cause of unintended latch inference in a combinational always block?', ['Not assigning an output in every branch (missing else/default)', 'Using non-blocking assignments', 'Declaring signals as wire', 'Using parameters'], 0, 'If an output is not assigned on every path, the synthesizer keeps the old value, creating a latch.', 'medium'),
        ],
      },
      {
        levelNumber: 3,
        name: 'Advanced',
        description: 'Simulation semantics, generate constructs and races.',
        questions: [
          q('What does a delay such as #10 do in a Verilog statement?', ['Delays execution by 10 simulation time units and is not synthesizable', 'Synthesizes into a 10 ns delay line', 'Waits for 10 clock cycles', 'Declares a 10-bit bus'], 0, 'Delays are simulation-only constructs; synthesis tools ignore them.', 'hard'),
          q('Which statement about generate blocks is correct?', ['They allow elaboration-time replication or conditional instantiation of hardware', 'They execute at run time on each clock edge', 'They can only be used in testbenches', 'They replace always blocks'], 0, 'Generate constructs are resolved at elaboration to build repeated or conditional structures.', 'hard'),
          q('What typically causes a simulation race condition in Verilog?', ['Several processes reading and writing the same variable in one time step with undefined ordering', 'Using too many modules', 'Using parameters', 'Synthesis tool bugs'], 0, 'Verilog does not define the order of concurrently active processes, so shared updates can race.', 'hard'),
        ],
      },
    ],
  },
  {
    name: 'DBMS',
    description: 'Database management systems: SQL, design and transactions.',
    levels: [
      {
        levelNumber: 1,
        name: 'Fundamentals',
        description: 'Core SQL and relational concepts.',
        questions: [
          q('Which SQL clause filters rows before they are grouped?', ['HAVING', 'WHERE', 'ORDER BY', 'LIMIT'], 1, 'WHERE filters individual rows before GROUP BY; HAVING filters groups afterwards.', 'easy'),
          q('Which key uniquely identifies each row in a table?', ['Foreign key', 'Primary key', 'Super index', 'Alternate view'], 1, 'A primary key uniquely identifies each record and cannot be NULL.', 'easy'),
          q("In the ACID properties of transactions, what does 'A' stand for?", ['Atomicity', 'Availability', 'Authorization', 'Aggregation'], 0, 'Atomicity means a transaction is all-or-nothing.', 'easy'),
        ],
      },
      {
        levelNumber: 2,
        name: 'Intermediate',
        description: 'Normalization, joins and indexing.',
        questions: [
          q('Which normal form removes partial dependencies on a composite primary key?', ['First Normal Form', 'Second Normal Form', 'Third Normal Form', 'Boyce-Codd Normal Form'], 1, '2NF requires that non-key attributes depend on the whole key, not just part of it.', 'medium'),
          q('Which join returns all rows from the left table and the matching rows from the right table?', ['INNER JOIN', 'LEFT JOIN', 'CROSS JOIN', 'NATURAL JOIN'], 1, 'LEFT JOIN keeps every left row, filling NULLs where the right side has no match.', 'medium'),
          q('What is the main trade-off of adding an index to a table?', ['Faster reads at the cost of extra storage and slower writes', 'Faster writes at the cost of slower reads', 'No effect on reads or writes', 'It removes the need for a primary key'], 0, 'Indexes speed up lookups but must be maintained on every insert, update and delete.', 'medium'),
        ],
      },
      {
        levelNumber: 3,
        name: 'Advanced',
        description: 'Transactions, isolation and storage structures.',
        questions: [
          q('Which isolation level prevents dirty reads but still allows non-repeatable reads?', ['READ UNCOMMITTED', 'READ COMMITTED', 'REPEATABLE READ', 'SERIALIZABLE'], 1, 'READ COMMITTED only exposes committed data, but a row can change between two reads.', 'hard'),
          q('In a B+ tree index, where are the actual record pointers stored?', ['Only in the leaf nodes', 'In every node', 'Only in the root', 'Only in internal nodes'], 0, 'B+ trees keep all data pointers in leaves, which are linked for range scans.', 'hard'),
          q('Which protocol guarantees conflict-serializable schedules by acquiring all locks before releasing any?', ['Two-phase locking', 'Write-ahead logging', 'Shadow paging', 'Checkpointing'], 0, 'Two-phase locking has a growing phase (acquire) followed by a shrinking phase (release).', 'hard'),
        ],
      },
    ],
  },
  {
    name: 'OOPS',
    description: 'Object-oriented programming concepts and design principles.',
    levels: [
      {
        levelNumber: 1,
        name: 'Fundamentals',
        description: 'Classes, objects and the core pillars.',
        questions: [
          q('Which OOP principle bundles data and methods together and restricts direct access to internal state?', ['Polymorphism', 'Encapsulation', 'Inheritance', 'Compilation'], 1, 'Encapsulation hides internal state behind a controlled interface.', 'easy'),
          q('What is an object in object-oriented programming?', ['An instance of a class', 'A blueprint for creating classes', 'A standalone function', 'A package of files'], 0, 'A class is the blueprint; an object is a concrete instance of it.', 'easy'),
          q('Inheritance allows a class to:', ['Acquire the properties and behaviour of another class', 'Hide all of its methods', 'Run without being compiled', 'Create objects of itself only'], 0, 'A derived class reuses and extends members of its base class.', 'easy'),
        ],
      },
      {
        levelNumber: 2,
        name: 'Intermediate',
        description: 'Polymorphism, overriding and abstraction.',
        questions: [
          q('Method overloading is an example of:', ['Compile-time polymorphism', 'Run-time polymorphism', 'Encapsulation', 'Data hiding'], 0, 'Overloads are resolved by the compiler based on the argument list.', 'medium'),
          q('Method overriding requires:', ['A subclass redefining a method with the same signature as in its superclass', 'Two methods with the same name but different parameters in one class', 'Two unrelated classes with the same method name', 'A private constructor'], 0, 'Overriding replaces the inherited implementation and enables run-time polymorphism.', 'medium'),
          q('What is an abstract class?', ['A class that cannot be instantiated directly and may declare abstract methods', 'A class with only private fields', 'A class that has no methods', 'A class that cannot be inherited'], 0, 'Abstract classes define a partial contract that concrete subclasses must complete.', 'medium'),
        ],
      },
      {
        levelNumber: 3,
        name: 'Advanced',
        description: 'Design principles and inheritance pitfalls.',
        questions: [
          q('Which SOLID principle states that subclasses must be substitutable for their base classes?', ['Single Responsibility', 'Open/Closed', 'Liskov Substitution', 'Interface Segregation'], 2, 'The Liskov Substitution Principle requires derived types to honour the base type contract.', 'hard'),
          q("The 'diamond problem' arises from:", ['Multiple inheritance with a shared base class causing ambiguity', 'Deep single inheritance chains', 'Using interfaces with no methods', 'Overloading constructors'], 0, 'When two parents share a grandparent, it is ambiguous which inherited member a child receives.', 'hard'),
          q("'Favour composition over inheritance' means:", ['Building behaviour by combining objects that hold references to others (has-a)', 'Always creating deeper class hierarchies', 'Avoiding the use of objects', 'Making all classes abstract'], 0, 'Composition is more flexible and less tightly coupled than inheritance.', 'hard'),
        ],
      },
    ],
  },
];
