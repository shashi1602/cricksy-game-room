const crypto = require("crypto");

const FIRST_NAMES = [
  "Arjun", "Mia", "Rohan", "Sara", "Leo", "Aisha", "Daniel", "Neha", "Tom", "Zara",
  "Karan", "Emma", "Vikram", "Olivia", "Sami", "Priya", "Noah", "Ishaan", "Maya", "Dev",
  "James", "Emily", "Michael", "Sarah", "Ryan", "Jessica", "Ethan", "Rachel", "Lucas", "Lauren",
  "Benjamin", "Hannah", "Oliver", "Sophie", "William", "Charlotte", "Henry", "Grace", "Samuel", "Amelia",
  "Jacob", "Lily", "Chris", "Ava", "Matt", "Chloe", "Jack", "Natalie", "David", "Victoria",
  "Omar", "Fatima", "Carlos", "Sofia", "Diego", "Elena", "Ken", "Mei", "Amina", "Kwame",
  "Ananya", "Kavya", "Rahul", "Aditya", "Nikhil", "Layla", "Yasmin", "Marco", "Lucia", "Hana",
  "Jin", "Sora", "Nia", "Jamal", "Leila", "Amir", "Rosa", "Javier", "Tanvi", "Shreya",
  "Arnav", "Rohit", "Varun", "Divya", "Meera", "Pooja", "Nisha", "Riya", "Khalid", "Zola"
];

const LAST_NAMES = [
  "Rao", "Carter", "Mehta", "Khan", "Fernandes", "Patel", "Cruz", "Sharma", "Walker", "Ali",
  "Gill", "Stone", "Nair", "Reed", "Iqbal", "Das", "Bennett", "Verma", "Lopez", "Kapoor",
  "Singh", "Reddy", "Iyer", "Joshi", "Malhotra", "Foster", "Hayes", "Brooks", "Morgan", "Parker",
  "Cooper", "Wilson", "Turner", "Miller", "Bailey", "Garcia", "Rodriguez", "Martinez", "Santos", "Rivera",
  "Ahmed", "Hassan", "Malik", "Rahman", "Chen", "Wong", "Kim", "Park", "Nakamura", "Okafor",
  "Mensah", "Thompson", "Mitchell", "Anderson", "Hughes", "Campbell", "Murphy", "Kelly", "Sullivan", "Russell",
  "Choudhury", "Banerjee", "Desai", "Kaur", "Chopra", "Bhatia", "Menon", "Pillai", "Gupta", "Agarwal",
  "Torres", "Morales", "Castillo", "Herrera", "Vargas", "Romero", "Flores", "Diaz", "Reyes", "Navarro",
  "Tanaka", "Suzuki", "Yamamoto", "Li", "Zhang", "Liu", "Huang", "Nguyen", "Tran", "Pham",
  "O'Brien", "Walsh", "Murray", "Byrne", "MacDonald", "Fraser", "Stewart", "Boyd", "Hamilton", "Coleman"
];

const SYSTEM_PLAYER_NAMES = [...new Set(
  FIRST_NAMES.flatMap((first) => LAST_NAMES.map((last) => `${first} ${last}`))
)];

function pickSystemPlayerName() {
  return SYSTEM_PLAYER_NAMES[Math.floor(Math.random() * SYSTEM_PLAYER_NAMES.length)] ?? "Alex Carter";
}

function createSystemPlayerId() {
  return `system_${crypto.randomBytes(8).toString("hex")}`;
}

module.exports = {
  pickSystemPlayerName,
  createSystemPlayerId,
  SYSTEM_PLAYER_NAMES
};
